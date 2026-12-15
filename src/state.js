import { existsSync, watch as fsWatch } from 'node:fs';
import { mapLimit, run } from './exec.js';
import { discoverRepos, getRemoteUrl, listWorktrees } from './git.js';
import { fetchBranchPrs, fetchPrDetails, parseGithubRemote, searchPrLists } from './github.js';
import { DEFAULT_SETTINGS } from './settings.js';
import { isHidden } from './session-removal.js';
import { createStatusTracker } from './status-tracker.js';
import { sessionAlerts } from './stuck.js';
import { log } from './log.js';
import { messageOf } from './errors.js';
import { findLeftovers, pruneMissing } from './worktree-leftovers.js';
import { queueWorktreeChanges } from './worktree-changes.js';

// git status only runs where files changed (see status-tracker.js) and GitHub data refreshes
// in the background on its own TTLs, so a full rebuild is cheap enough to do every few seconds.
const STATE_TTL_MS = 3_000;
// Sessions alone are cheap (local files, no git status, no GitHub), so they can be much fresher.
const SESSIONS_TTL_MS = 2_000;
const LOCAL_TTL_MS = 3_000;
// The sessions view shows PR links from the last full scan; rescan in the background when it gets this old.
// How old the GitHub data the sessions view borrows (PR links, checks) may get before it's fetched again.
const GITHUB_STALE_MS = 5 * 60_000;
// The repos under the roots are found again when a root folder changes (a clone, a new worktree beside
// the others); this is the safety net. A root that can't be watched is looked through every minute.
const REPOS_TTL_MS = 10 * 60_000;
const UNWATCHED_REPOS_TTL_MS = 60_000;
// After a root folder changes, the repos are looked for on every build for this long, so a clone
// still creating its .git when the folder appeared is found once it has.
const ROOTS_SETTLE_MS = 30_000;
const PR_TTL_MS = 60_000;
// A PR's checks while any still run; once all have finished, nothing changes them but a re-run or a
// new commit (which gets a fetch of its own, see attachChecks), so they're looked at far less often.
const CHECKS_TTL_MS = 90_000;
const SETTLED_CHECKS_TTL_MS = 10 * 60_000;
const REPO_CONCURRENCY = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
// Defaults; config.json can change each of these (see settings.js).
// An idle session untouched this long is treated as parked, not waiting on you.
export const PARKED_AFTER_MS = DEFAULT_SETTINGS.agents.parkedAfterMs;
// An interrupted session flags its worktree for this long; after that it's history, not a to-do.
export const INTERRUPTED_ATTENTION_MS = DEFAULT_SETTINGS.agents.interruptedAttentionMs;
const ATTENTION_FLAGS = new Set([
  'agent-waiting', 'agent-interrupted', 'checks-failing', 'changes-requested', 'merge-conflict', 'conflicted',
]);

/** The worktree that contains `cwd`, preferring the deepest match. */
export function findWorktreeForPath(worktreePaths, cwd) {
  return worktreePaths
    .filter((path) => cwd === path || cwd.startsWith(`${path}/`))
    .reduce((best, path) => (!best || path.length > best.length ? path : best), null);
}

/**
 * Pick the PR for a branch: open beats merged/closed, then most recently updated.
 * Long-lived branch names are often reused by PRs from forks, so they never match.
 */
export function matchPr(prs, branch, isLongLivedBranch = DEFAULT_SETTINGS.git.isLongLivedBranch) {
  if (!branch || isLongLivedBranch(branch)) return null;
  const rank = (pr) => (pr.state === 'OPEN' ? 1 : 0);
  return prs
    .filter((pr) => pr.headRefName === branch)
    .sort((a, b) => rank(b) - rank(a) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
}

export function isParked(session, now = Date.now(), parkedAfterMs = PARKED_AFTER_MS) {
  // An open question is never parked, however old: it's still waiting on you.
  return session.status === 'idle' && !session.needsYou && Boolean(session.statusUpdatedAt) && now - session.statusUpdatedAt > parkedAfterMs;
}

/** Short, UI-facing labels describing what needs doing in a worktree. */
/** A worktree's most recent session died mid-turn, recently, and nothing is running there now. */
export function wasInterrupted(lastSession, liveSessions, now = Date.now(), attentionMs = INTERRUPTED_ATTENTION_MS) {
  return liveSessions.length === 0
    && lastSession?.transcript?.endState === 'interrupted'
    && now - lastSession.updatedAt <= attentionMs;
}

export function deriveFlags(
  { isMain, status, pr, liveSessions, lastSession = null },
  now = Date.now(),
  { parkedAfterMs, interruptedAttentionMs } = DEFAULT_SETTINGS.agents,
) {
  const flags = [];
  const dirty = Boolean(status && (status.changed || status.untracked || status.conflicted));
  if (liveSessions.some((s) => s.status === 'busy')) flags.push('agent-busy');
  if (liveSessions.some((s) => s.status === 'idle' && !isParked(s, now, parkedAfterMs))) flags.push('agent-waiting');
  if (wasInterrupted(lastSession, liveSessions, now, interruptedAttentionMs)) flags.push('agent-interrupted');
  if (status?.conflicted) flags.push('conflicted');
  if (dirty) flags.push('dirty');
  if (status?.behind) flags.push('behind');
  if (pr?.state === 'OPEN') {
    if (pr.checks?.state === 'failing') flags.push('checks-failing');
    if (pr.reviewDecision === 'CHANGES_REQUESTED') flags.push('changes-requested');
    if (pr.reviewDecision === 'APPROVED') flags.push('approved');
    if (pr.mergeStateStatus === 'DIRTY') flags.push('merge-conflict');
  }
  if (!isMain && (pr?.state === 'MERGED' || pr?.state === 'CLOSED') && !dirty && liveSessions.length === 0) {
    flags.push('cleanup');
  }
  return flags;
}

export function needsAttention(flags) {
  return flags.some((flag) => ATTENTION_FLAGS.has(flag));
}

function latestOf(...timestamps) {
  const valid = timestamps.filter((t) => Number.isFinite(t));
  return valid.length ? Math.max(...valid) : null;
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./live-config.js').createLiveConfig>} deps.config
 * @param {ReturnType<typeof import('./agents/providers.js').createAgentProviders>} deps.agents
 * @param {ReturnType<typeof import('./cache.js').createSwrCache>} deps.cache
 * @param {ReturnType<typeof createStatusTracker>} [deps.statusTracker]
 * @param {{ fetchBranchPrs: typeof fetchBranchPrs, fetchPrDetails: typeof fetchPrDetails, searchPrLists: typeof searchPrLists }} [deps.github]
 * @param {() => object|null} [deps.prSnapshot] The PR page's live sync (see pr-sync.js), whose
 *   details for your open PRs are reused here instead of being fetched a second time.
 * @param {(dir: string, listener: () => void) => import('node:fs').FSWatcher} [deps.watchRoot] Watches a root folder
 *   (fs.watch, not recursive), so a repo added or removed there is found without a periodic look.
 * @param {() => number} [deps.now] The clock, for how recently a root folder changed and when a view was made.
 * @param {() => Promise<Map<string, number>>} [deps.hiddenSessions] Ended sessions deleted from the lists, with when each ended.
 * @param {(dir: string, args: string[]) => Promise<string>} [deps.git] Runs git in `dir`: here, only to prune entries whose folder is gone.
 * @param {typeof findLeftovers} [deps.leftovers] Finds the worktree folders git no longer knows (see worktree-leftovers.js).
 * @param {(path: string) => boolean} [deps.folderExists]
 */
export function createStateService({
  config, agents, cache,
  statusTracker = createStatusTracker(),
  github = { fetchBranchPrs, fetchPrDetails, searchPrLists },
  prSnapshot = () => null,
  watchRoot = (dir, listener) => fsWatch(dir, { persistent: false }, listener),
  now = Date.now,
  hiddenSessions = async () => new Map(),
  git = (dir, args) => run('git', ['-C', dir, ...args]),
  leftovers = findLeftovers,
  folderExists = existsSync,
}) {
  const settings = config.settings ?? DEFAULT_SETTINGS;
  const gitIn = queueWorktreeChanges(git);

  /**
   * A cached GitHub read. With `github` off (the local view) it never calls
   * GitHub and uses whatever the last full scan cached, or `fallback`.
   */
  function fromGithub(key, ttlMs, load, { force, github, fallback }) {
    if (!github) return Promise.resolve(cache.peek(key) ?? fallback);
    return cache.get(key, ttlMs, load, { force });
  }

  /** Your open PRs: from the PR sync once it has loaded, otherwise one search. */
  async function fetchMyOpenPrs(scan, sync) {
    if (sync?.loaded) return sync.authored;
    return fromGithub('my-open-prs', PR_TTL_MS, async () => (await github.searchPrLists(['authored'])).authored, { ...scan, fallback: [] });
  }

  /**
   * The PRs for every checked-out branch, in one batched query. A new branch
   * set (a worktree added or switched) refetches right away instead of waiting out the TTL.
   */
  async function loadBranchPrs(requests, scan) {
    const signature = JSON.stringify(requests);
    const empty = { signature, byRepo: {}, errors: [] };
    if (requests.length === 0) return empty;
    const cached = cache.peek('branch-prs');
    const force = scan.force || (scan.github && cached !== undefined && cached.signature !== signature);
    try {
      return await fromGithub('branch-prs', PR_TTL_MS, async () => ({ signature, ...await github.fetchBranchPrs(requests) }),
        { ...scan, force, fallback: empty });
    } catch (error) {
      return { ...empty, errors: [{ source: 'github', message: messageOf(error) }] };
    }
  }

  async function attachChecks(repo, pr, scan, sync) {
    if (!pr || pr.state !== 'OPEN') return pr;
    // The PR sync keeps your open PRs' checks fresh already; only other people's need a fetch.
    const synced = sync?.entries.get(`${repo}#${pr.number}`)?.pr;
    if (synced) {
      const { checks, mergeStateStatus, reviewDecision, isDraft } = synced;
      return { ...pr, checks, mergeStateStatus, reviewDecision, isDraft };
    }
    const load = () => github.fetchPrDetails([{ repo, number: pr.number }], settings.ci);
    // Keyed by the PR's last commit, as the branch lookup reports it: a new commit is fetched at once.
    const key = `checks:${repo}#${pr.number}@${pr.headRefOid ?? ''}`;
    const settled = ['passing', 'failing', 'none'].includes(cache.peek(key)?.[0]?.checks?.state);
    const [detail] = await fromGithub(key, settled ? SETTLED_CHECKS_TTL_MS : CHECKS_TTL_MS, load, { ...scan, fallback: [] });
    return { ...pr, ...detail };
  }

  async function buildWorktree({ repo, remote, worktree, status, refs, prs, liveSessions, hidden, scan, sync }) {
    const isMain = worktree.path === repo.mainPath;
    const pr = remote ? await attachChecks(remote, matchPr(prs, worktree.branch, settings.git.isLongLivedBranch), scan, sync) : null;
    const lastSession = await agents.latestSession(worktree.path);
    const recentSessions = (await agents.recentSessions(worktree.path, {
      exclude: new Set(liveSessions.map((s) => s.sessionId)),
    })).filter((s) => !isHidden({ sessionId: s.sessionId, endedAt: s.updatedAt }, hidden));
    const lastCommit = worktree.branch ? refs.get(worktree.branch) ?? null : null;
    const flags = deriveFlags({ isMain, status, pr, liveSessions, lastSession }, Date.now(), settings.agents);
    return {
      ...worktree,
      isMain,
      status,
      lastCommit,
      pr,
      agents: { live: liveSessions, last: lastSession, recent: recentSessions },
      flags,
      needsAttention: needsAttention(flags),
      lastActivityAt: latestOf(
        lastCommit?.committedAt,
        lastSession?.updatedAt,
        pr ? Date.parse(pr.updatedAt) : null,
        ...liveSessions.map((s) => s.statusUpdatedAt),
      ),
    };
  }

  async function buildRepo({ repo, github: remote, refs }, { sessionsByWorktree, hidden, branchPrs, scan, sync }) {
    // git status is the slow part of a local scan; the sessions view leaves it out.
    const statuses = scan.git ? await statusTracker.statuses(repo.worktrees) : repo.worktrees.map(() => null);
    const worktrees = await Promise.all(repo.worktrees.map((worktree, i) => buildWorktree({
      repo, remote, worktree, refs, scan, sync, hidden,
      status: statuses[i],
      prs: (remote && branchPrs.byRepo[remote]) ?? [],
      liveSessions: sessionsByWorktree.get(worktree.path) ?? [],
    })));
    return { name: repo.name, mainPath: repo.mainPath, github: remote, worktrees };
  }

  function groupSessions(liveSessions, worktreePaths) {
    const byWorktree = new Map();
    const unmatched = [];
    for (const session of liveSessions) {
      const path = findWorktreeForPath(worktreePaths, session.cwd);
      if (path) byWorktree.set(path, [...(byWorktree.get(path) ?? []), session]);
      else unmatched.push(session);
    }
    return { byWorktree, unmatched };
  }

  /** Attach the repo and branch each ended session ran in, when it was inside a known worktree. */
  function locateEnded(ended, repos) {
    const byPath = new Map(repos.flatMap((repo) => repo.worktrees.map((w) => [w.path, { repo, worktree: w }])));
    return ended.map((session) => {
      const path = findWorktreeForPath([...byPath.keys()], session.cwd);
      const where = path ? byPath.get(path) : null;
      return {
        ...session,
        repoName: where?.repo.name ?? null,
        worktreePath: path,
        branch: where?.worktree.branch ?? session.transcript.gitBranch,
        prUrl: where?.worktree.pr?.url ?? null,
        prNumber: where?.worktree.pr?.number ?? null,
      };
    });
  }

  /** One request per relevant repo: its checked-out branches that could have a PR. */
  function branchRequests(reposWithRemote, prRepos) {
    return reposWithRemote
      .filter(({ github: remote }) => remote && prRepos.has(remote))
      .map(({ repo, github: remote }) => ({
        repo: remote,
        branches: [...new Set(repo.worktrees.map((w) => w.branch)
          .filter((branch) => branch && !settings.git.isLongLivedBranch(branch)))],
      }))
      .filter((request) => request.branches.length > 0);
  }

  /** Repos worth querying GitHub for: those with linked worktrees, live agents, or my open PRs. */
  function relevantGithubRepos(reposWithRemote, myOpenPrs, sessionsByWorktree) {
    const active = reposWithRemote
      .filter(({ repo, github }) => github && (
        repo.worktrees.length > 1 || repo.worktrees.some((w) => sessionsByWorktree.has(w.path))
      ))
      .map(({ github }) => github);
    return new Set([...active, ...myOpenPrs.map((pr) => pr.repository.nameWithOwner)]);
  }

  /** The repos under the roots, with each one's origin URL; both change rarely, so they're cached together. */
  async function discoverWithRemotes() {
    const discovered = await withoutMissingEntries(await discoverRepos(config.roots));
    const remotes = await mapLimit(discovered.repos, REPO_CONCURRENCY, (repo) => getRemoteUrl(repo.mainPath));
    return { ...discovered, remotes, leftovers: await findLeftoversIn(discovered.repos) };
  }

  /** The worktree folders git no longer knows (see worktree-leftovers.js); none, if looking fails. */
  function findLeftoversIn(repos) {
    return leftovers(config.roots, repos).catch((error) => {
      log.warn('looking for leftover worktree folders', error);
      return [];
    });
  }

  /** The repos with git's entries for folders that are gone pruned (see worktree-leftovers.js), and those repos' lists read again. */
  async function withoutMissingEntries(discovered) {
    const pruned = new Set(await pruneMissing(discovered.repos, gitIn));
    if (pruned.size === 0) return discovered;
    const repos = await mapLimit(discovered.repos, REPO_CONCURRENCY, async (repo) => (
      pruned.has(repo.mainPath) ? { ...repo, worktrees: await listWorktrees(repo.mainPath).catch(() => repo.worktrees) } : repo));
    return { ...discovered, repos };
  }

  const rootWatchers = new Map(); // root folder -> FSWatcher
  let rootsChangedAt = -Infinity;
  // Root changes are ordered by a counter, not the clock: a change and a look can share a millisecond.
  let rootChanges = 0;
  let rootChangesSeen = 0;

  /** Watch each root folder (not what's inside its repos) for folders added, removed or renamed. */
  function watchRoots(roots) {
    for (const [root, watcher] of rootWatchers) {
      if (!roots.includes(root)) {
        watcher.close();
        rootWatchers.delete(root);
      }
    }
    for (const root of roots.filter((r) => !rootWatchers.has(r))) {
      try {
        const watcher = watchRoot(root, () => {
          rootsChangedAt = now();
          rootChanges += 1;
        });
        watcher.on('error', () => {
          watcher.close();
          rootWatchers.delete(root);
        });
        watcher.unref?.();
        rootWatchers.set(root, watcher);
      } catch {
        // Unwatchable (missing, permissions): found again every minute instead.
      }
    }
  }

  /** How old the repo list may be: any age is too old right after a root folder changed; longer while every root is watched. */
  function reposTtl() {
    if (now() - rootsChangedAt < ROOTS_SETTLE_MS) return -1;
    return config.roots.every((root) => rootWatchers.has(root)) ? REPOS_TTL_MS : UNWATCHED_REPOS_TTL_MS;
  }

  /** Find the repos, noting which root changes this look has seen. */
  function lookForRepos() {
    rootChangesSeen = rootChanges;
    return discoverWithRemotes();
  }

  /**
   * The repos and their worktrees, from the cache, with the worktree list (and
   * origin) of any repo where a branch was switched, a worktree added or
   * removed, or its config changed (the status tracker sees those) read again
   * now, and kept in the cache, rather than when the cache next expires. If
   * that fails, everything is found again.
   */
  async function currentRepos(force) {
    watchRoots(config.roots);
    // A root changed since the last look: look now (builds run in the background, so no page waits on it).
    const discovered = rootChanges > rootChangesSeen
      ? await cache.reload('repos', lookForRepos)
      : await cache.get('repos', reposTtl(), lookForRepos, { force });
    const changed = [...statusTracker.takeWorktreeListChanges()].filter((path) => discovered.repos.some((r) => r.mainPath === path));
    if (changed.length === 0) return discovered;
    return cache.reload('repos', async () => {
      // A discovery may have finished meanwhile: start from the newest list.
      const base = cache.peek('repos') ?? discovered;
      try {
        const fresh = new Map(await mapLimit(changed, REPO_CONCURRENCY, async (path) => (
          [path, { worktrees: await listWorktrees(path), remote: await getRemoteUrl(path) }])));
        const updated = await withoutMissingEntries({
          ...base,
          repos: base.repos.map((repo) => (fresh.has(repo.mainPath) ? { ...repo, worktrees: fresh.get(repo.mainPath).worktrees } : repo)),
        });
        return {
          ...updated,
          remotes: base.repos.map((repo, i) => (fresh.has(repo.mainPath) ? fresh.get(repo.mainPath).remote : base.remotes[i])),
          leftovers: await findLeftoversIn(updated.repos),
        };
      } catch (error) {
        log.warn('refreshing the changed repos (looking for every repo instead)', error);
        return lookForRepos();
      }
    });
  }

  /**
   * The whole board. `github: false` uses only PR data a full scan already
   * cached; `git: false` also skips git status, leaving just sessions.
   */
  async function build({ force = false, github = true, git = true } = {}) {
    const scan = { force, github, git };
    const errors = [];
    const discovered = await currentRepos(force);
    errors.push(...discovered.errors);
    // Watching is what lets a scan skip git status, and reading branches, where nothing changed.
    await statusTracker.track(discovered.repos);
    const branchRefs = await statusTracker.branchRefs(discovered.repos);

    const worktreePaths = discovered.repos.flatMap((r) => r.worktrees.map((w) => w.path));
    const startedAt = Date.now();
    // Each with its alerts (see stuck.js): when it would count as stuck, and whether its context is too full.
    const leftoverFolders = discovered.leftovers ?? [];
    const liveSessions = (await agents.liveSessions())
      .map((s) => ({
        ...s,
        parked: isParked(s, startedAt, settings.agents.parkedAfterMs),
        ...sessionAlerts(s, settings.agents),
        // Its folder was deleted under it (or is only a leftover now): it can't do any more work there.
        folderGone: !folderExists(s.cwd) || leftoverFolders.some((l) => s.cwd === l.path || s.cwd.startsWith(`${l.path}/`)),
      }));
    const { byWorktree, unmatched } = groupSessions(liveSessions, worktreePaths);
    // Sessions you deleted from the lists stay off them; their transcripts are still there to resume.
    const hidden = await hiddenSessions();
    const ended = (await agents.endedSessions({
      since: startedAt - settings.agents.endedHistoryMs,
      liveSessionIds: new Set(liveSessions.map((s) => s.sessionId)),
    })).filter((s) => !isHidden(s, hidden));

    const sync = prSnapshot();
    const myOpenPrs = await fetchMyOpenPrs(scan, sync).catch((error) => {
      errors.push({ source: 'github', message: error.message });
      return [];
    });
    const reposWithRemote = discovered.repos.map((repo, i) => ({ repo, github: parseGithubRemote(discovered.remotes[i]), refs: branchRefs[i] }));
    const prRepos = relevantGithubRepos(reposWithRemote, myOpenPrs, byWorktree);

    const branchPrs = await loadBranchPrs(branchRequests(reposWithRemote, prRepos), scan);
    errors.push(...branchPrs.errors);

    const repos = await mapLimit(reposWithRemote, REPO_CONCURRENCY, (repo) => buildRepo(repo, {
      sessionsByWorktree: byWorktree, hidden, branchPrs, scan, sync,
    }));

    const matchedPrUrls = new Set(repos.flatMap((r) => r.worktrees.map((w) => w.pr?.url).filter(Boolean)));
    return {
      generatedAt: now(),
      roots: config.roots,
      repos,
      liveSessions,
      unmatchedSessions: unmatched,
      endedSessions: locateEnded(ended, repos).map((s) => ({
        ...s,
        needsAttention: s.endState === 'interrupted' && startedAt - s.endedAt <= settings.agents.interruptedAttentionMs,
      })),
      endedHistoryDays: Math.round((settings.agents.endedHistoryMs / DAY_MS) * 10) / 10,
      prsWithoutWorktree: myOpenPrs.filter((pr) => !matchedPrUrls.has(pr.url)),
      leftoverFolders,
      errors: [...new Map(errors.map((e) => [e.message, e])).values()],
    };
  }

  const getState = ({ force = false } = {}) => cache.get('state', STATE_TTL_MS, () => build({ force }), { force });

  // When the GitHub data was last fetched for the sessions view, if it was (a full scan fetches it too).
  let githubRefreshedAt = 0;

  /**
   * Keep the GitHub data the sessions view borrows (each worktree's PR and checks) from going stale, while only
   * the Tasks or Agents page is open. Only GitHub is asked: git status, which a full scan runs in every worktree,
   * is no part of that view, and running it everywhere at once every few minutes was a burst of work for nothing.
   */
  function refreshGithubIfOld() {
    // The server's startup scan fetches it first; this only keeps it from going stale.
    const lastFull = cache.peek('state')?.generatedAt;
    if (!lastFull) return;
    if (now() - Math.max(lastFull, githubRefreshedAt) <= GITHUB_STALE_MS) return;
    githubRefreshedAt = now();
    build({ git: false }).catch((error) => log.warn("refreshing the PR links the Tasks and Agents pages show", error));
  }

  return {
    /** Everything, GitHub included: the Worktrees page. */
    getState,
    /** git and sessions, no GitHub calls: what the PR page needs to know about local checkouts. */
    getLocal: ({ force = false } = {}) => cache.get('local', LOCAL_TTL_MS, () => build({ force, github: false }), { force }),
    /** Sessions and where they run, without git status or GitHub calls: the Agents page, badges and actions. */
    getSessions: ({ force = false } = {}) => {
      refreshGithubIfOld();
      return cache.get('sessions', SESSIONS_TTL_MS, () => build({ force, github: false, git: false }), { force });
    },
    /** Find the repos and their worktrees again now, say after New task added one. */
    rediscover: () => cache.reload('repos', lookForRepos),
    /** Settings changed: find the repos again (the roots may have), and build every view afresh with the new settings. */
    settingsChanged: async () => {
      await cache.reload('repos', lookForRepos);
      for (const key of ['state', 'local', 'sessions']) cache.invalidate(key);
    },
    /** Sessions were deleted from the lists: every view is built afresh, without them. */
    sessionsRemoved: () => {
      for (const key of ['state', 'local', 'sessions']) cache.invalidate(key);
    },
    /** The sessions view rebuilt now, for a session that just changed; the repo list stays cached. */
    refreshSessions: () => cache.reload('sessions', () => build({ github: false, git: false })),
  };
}
