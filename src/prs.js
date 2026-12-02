import { ActionError, messageOf } from './errors.js';
import { fetchRepoPrLists, isCopilotLogin, requestCopilotReview } from './github.js';
import { BACKGROUND_FACTOR, RETURN_FRESH_MS, createPrSync } from './pr-sync.js';
import { DEFAULT_SETTINGS } from './settings.js';
import { log } from './log.js';

// How often the scheduler looks for due refreshes, and how long a page or badge
// request keeps it running once no PR page stream is open.
const TICK_MS = 5_000;
const WATCH_GRACE_MS = 2 * 60_000;
// The Worktrees page polls every few seconds; this covers a few missed polls.
const ACTIVE_GRACE_MS = 30_000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export { ActionError };

/** Most urgent first; the PR page sorts by this. */
export const STAGE_ORDER = [
  'merge-conflict',
  'checks-failing',
  'changes-requested',
  'ready',
  'blocked',
  'needs-update',
  'checks-running',
  'awaiting-review',
  'draft',
  'unknown',
];

/** The single headline status for a PR: the most urgent thing about it. */
export function prStage(pr) {
  if (pr.error) return 'unknown';
  if (pr.isDraft) return 'draft';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'merge-conflict';
  if (pr.checks?.state === 'failing') return 'checks-failing';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes-requested';
  if (pr.checks?.state === 'pending') return 'checks-running';
  if (pr.mergeStateStatus === 'BEHIND') return 'needs-update';
  const approved = pr.reviewDecision === 'APPROVED' || (!pr.reviewDecision && pr.mergeStateStatus === 'CLEAN');
  if (approved) return pr.mergeStateStatus === 'BLOCKED' ? 'blocked' : 'ready';
  return 'awaiting-review';
}

/** Whether Copilot has reviewed this PR and whether a Copilot review is currently requested. */
export function copilotStatus(pr, reviewer = DEFAULT_SETTINGS.github.copilotReviewer) {
  const review = (pr.reviews ?? []).find((r) => isCopilotLogin(r.login, reviewer));
  return {
    requested: (pr.requested ?? []).some((r) => !r.isTeam && isCopilotLogin(r.name, reviewer)),
    lastReviewedAt: review?.submittedAt ?? null,
  };
}

/** Validate an action body: { repo: "owner/name", number: positive integer }. */
export function parsePrRef(body) {
  const repo = typeof body?.repo === 'string' ? body.repo : '';
  const number = Number(body?.number);
  if (!REPO_PATTERN.test(repo) || !Number.isInteger(number) || number <= 0) {
    throw new ActionError(400, 'Expected { repo: "owner/name", number: <positive integer> }');
  }
  return { repo, number };
}

export function sortByStage(prs) {
  const rank = (pr) => STAGE_ORDER.indexOf(pr.stage);
  return [...prs].sort((a, b) => rank(a) - rank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** The GitHub repos ("owner/name") of your folders, each once. */
export function githubRepos(state) {
  return [...new Set(state.repos.map((repo) => repo.github).filter(Boolean))];
}

/** Index local worktrees by "owner/repo#branch" so PRs can link to where they are checked out. */
export function buildLocalIndex(state) {
  const entries = state.repos.flatMap((repo) => (repo.github ? repo.worktrees : [])
    .filter((w) => w.branch)
    .map((w) => [`${repo.github}#${w.branch}`, {
      path: w.path,
      dirty: w.flags.includes('dirty'),
      agents: w.agents.live.map((s) => ({ name: s.name, status: s.status, parked: Boolean(s.parked) })),
      // Recent sessions in this checkout, for the "Open ▾" menu's resume choices.
      sessions: w.agents.recent ?? [],
    }]));
  return new Map(entries);
}

function lightPr(item) {
  return {
    repo: item.repository.nameWithOwner,
    number: item.number,
    title: item.title,
    url: item.url,
    isDraft: item.isDraft,
    updatedAt: item.updatedAt,
    author: item.author?.login ?? null,
    commentsCount: item.commentsCount ?? 0,
  };
}

/** Details for a tracked PR, falling back to its search result if they never loaded. */
function prFromEntry(item, entry) {
  if (!entry?.pr) return { ...lightPr(item), error: entry?.error ?? 'Not loaded yet', fetchedAt: entry?.fetchedAt ?? null };
  return { ...entry.pr, fetchedAt: entry.fetchedAt, refreshError: entry.error };
}

/**
 * The pull requests page. Data comes from an in-memory copy kept fresh by a
 * scheduler that runs at full pace while a PR page is streaming, slower while
 * only header badges ask, and not at all when nothing is open.
 */
/**
 * `getGithubRepos()`, when given, names the GitHub repos of your folders ("owner/name"): their open PRs are read
 * straight from GitHub as well as searched for.
 * `agentReviews()`, when given, gives the PR review agents' statuses (see pr-review.js) as { statusOf(key), canReview(repo) }:
 * each PR awaiting your review shows its own, and Review only where its repo is cloned here.
 */
export function createPrService({
  getLocalIndex, getGithubRepos = /** @type {(() => Promise<string[]>) | null} */ (null), settings = DEFAULT_SETTINGS, sync = /** @type {ReturnType<typeof createPrSync> | null} */ (null), now = Date.now,
  agentReviews = /** @type {(() => Promise<{ statusOf: (key: string) => Record<string, any> | null, canReview: (repo: string) => boolean }>) | null} */ (null),
}) {
  const listeners = new Set();
  let lastTouched = 0;
  let lastActive = 0;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  // Your repos' own open PRs join the search's, which can be minutes behind a new one.
  // Repos GitHub couldn't find (a deleted fork, say), left out until switchyard restarts.
  const unreachable = new Set();
  const repoLists = getGithubRepos ? async () => fetchRepoPrLists(await getGithubRepos(), { unreachable }) : null;
  const prSync = sync ?? createPrSync({ settings, repoLists, onUpdate: () => notify() });

  async function build() {
    await prSync.ensureLoaded();
    const snap = prSync.snapshot();
    const errors = [...snap.errors];
    const local = await getLocalIndex().catch((error) => {
      errors.push({ source: 'local', message: error.message });
      return new Map();
    });
    const reviews = agentReviews ? await agentReviews().catch((error) => {
      errors.push({ source: 'reviews', message: error.message });
      return null;
    }) : null;
    const key = (item) => `${item.repository.nameWithOwner}#${item.number}`;
    const enrich = (item) => {
      const pr = prFromEntry(item, snap.entries.get(key(item)));
      return {
        ...pr,
        stage: prStage(pr),
        copilot: pr.error ? null : copilotStatus(pr, settings.github.copilotReviewer),
        local: local.get(`${pr.repo}#${pr.headRefName}`) ?? null,
      };
    };
    // A PR awaiting your review, or one of yours: its review agent's status, outdated once the PR has a newer head than it reviewed.
    const withAgentReview = (pr) => {
      const review = reviews?.statusOf(`${pr.repo}#${pr.number}`) ?? null;
      return {
        ...pr,
        canAgentReview: reviews?.canReview(pr.repo) ?? false,
        agentReview: review && { ...review, outdated: Boolean(pr.headRefOid && review.headSha && pr.headRefOid !== review.headSha) },
      };
    };
    const authoredKeys = new Set(snap.authored.map(key));
    const detailedKeys = new Set([...snap.authored, ...snap.direct].map(key));
    return {
      generatedAt: now(),
      syncedAt: snap.syncedAt,
      authored: sortByStage(snap.authored.map((item) => withAgentReview(enrich(item)))),
      reviewRequested: sortByStage(snap.direct.filter((item) => !authoredKeys.has(key(item))).map((item) => withAgentReview(enrich(item)))),
      teamReviewRequested: snap.team
        .filter((item) => !detailedKeys.has(key(item)))
        .map(lightPr)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      errors,
    };
  }

  // One build at a time: changes during a build (a busy session sends many) make one more, so the last page sent is
  // never older than the last change.
  /** @type {Promise<void> | null} */
  let building = null;
  let changedAgain = false;
  function notify() {
    if (listeners.size === 0) return Promise.resolve();
    if (building) {
      changedAgain = true;
      return building;
    }
    building = (async () => {
      try {
        do {
          changedAgain = false;
          if (listeners.size === 0) break;
          try {
            const page = await build();
            listeners.forEach((listener) => listener(page));
          } catch (error) {
            // A failed rebuild leaves streams on their last page; the next change retries.
            log.warn('rebuilding the PRs page', error);
          }
        } while (changedAgain);
      } finally {
        building = null;
      }
    })();
    return building;
  }

  async function getPrs({ force = false } = {}) {
    lastTouched = now();
    if (force) await prSync.refreshAll();
    return build();
  }

  /**
   * Just what the header badges read (see nav.js): your PRs with their stages,
   * and the PRs awaiting your review that aren't yours. From the sync alone, so
   * a badge never builds the local worktrees or reads the review agents.
   */
  async function forBadges() {
    lastTouched = now();
    await prSync.ensureLoaded();
    const snap = prSync.snapshot();
    const key = (item) => `${item.repository.nameWithOwner}#${item.number}`;
    const authoredKeys = new Set(snap.authored.map(key));
    return {
      authored: snap.authored.map((item) => ({ stage: prStage(prFromEntry(item, snap.entries.get(key(item)))) })),
      reviewRequested: snap.direct.filter((item) => !authoredKeys.has(key(item))),
    };
  }

  /**
   * A page showing PR status without streaming this one (the Worktrees page)
   * is watching too: keep the sync at full pace and make sure it has started.
   */
  function markActive() {
    lastActive = now();
    lastTouched = lastActive;
    prSync.ensureLoaded().catch(() => {});
  }

  /** The sync's current data, for the Worktrees page; never waits on GitHub. */
  const syncSnapshot = () => prSync.snapshot();

  /** Interval multiplier for the current audience, or null to pause. */
  function pace() {
    if (listeners.size > 0 || now() - lastActive < ACTIVE_GRACE_MS) return 1;
    return now() - lastTouched < WATCH_GRACE_MS ? BACKGROUND_FACTOR : null;
  }

  function start() {
    timer ??= setInterval(() => {
      const factor = pace();
      if (factor) prSync.tick({ factor }).catch(() => {});
    }, TICK_MS);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /**
   * Stream page updates to `listener`. Opening the page (or coming back to it)
   * re-checks anything older than a few seconds: you may have just changed it on GitHub.
   */
  function subscribe(listener) {
    listeners.add(listener);
    prSync.ensureLoaded().then(() => prSync.tick({ freshWithin: RETURN_FRESH_MS })).catch(() => {});
    return () => listeners.delete(listener);
  }

  /** Request a Copilot review, but only for a PR the page currently lists as yours or awaiting your review. */
  async function copilotReview(body) {
    const ref = parsePrRef(body);
    const page = await getPrs();
    const known = [...page.authored, ...page.reviewRequested]
      .some((pr) => pr.repo === ref.repo && pr.number === ref.number);
    if (!known) throw new ActionError(404, `${ref.repo}#${ref.number} is not on the pull requests page`);
    try {
      await requestCopilotReview(ref, settings.github.copilotReviewer);
    } catch (error) {
      throw new ActionError(502, messageOf(error));
    }
    await prSync.refreshPr(ref);
    return { requested: true, ...ref };
  }

  /** A review agent started, moved on or went: open PR pages get the page afresh. */
  const reviewsChanged = () => notify();

  return { getPrs, forBadges, subscribe, start, stop, pace, markActive, syncSnapshot, copilotReview, reviewsChanged };
}
