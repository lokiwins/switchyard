import { watch as fsWatch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { mapLimit } from './exec.js';
import { getBranchRefs as gitBranchRefs, getStatuses as gitStatuses } from './git.js';
import { log } from './log.js';

// Even with no file events, rerun git status this often, in case an event was missed.
const RECHECK_MS = 5 * 60_000;
// Each worktree is rechecked at its own point in the last half of that interval, so they don't all go at once.
const RECHECK_SPREAD = 0.5;

/** A worktree's fixed point in [0, 1), from its path: where in the spread its rechecks fall. */
export function staggerOf(path) {
  let hash = 2166136261; // FNV-1a
  for (let i = 0; i < path.length; i += 1) hash = Math.imul(hash ^ path.charCodeAt(i), 16777619);
  return (hash >>> 0) / 2 ** 32;
}
const pathStagger = staggerOf;
// Repos whose branches are read at once (a first scan reads them all).
const REFS_CONCURRENCY = 4;
// The only files under .git that change what git status reports; tools write plenty of
// others (objects, logs, locks, watchman cookies), which the periodic recheck covers anyway.
const REPO_WIDE_GIT_PATHS = /^(refs\/.*|packed-refs|config)$/; // branch tips and upstreams: every worktree's ahead/behind
const WORKTREE_GIT_FILES = /^(index|HEAD)$/;
const LINKED_GIT_PATH = /^worktrees\/([^/]+)\/(.+)$/;
// What git worktree list reports (each worktree's HEAD, so its branch, and the worktrees git knows
// of), and the config that holds the repo's origin.
const WORKTREE_LIST_PATHS = /^(HEAD|config|worktrees(\/[^/]+(\/(HEAD|gitdir))?)?)$/;
// Watchman's sync files, written into watched folders every minute or so.
const IGNORED_FILES = /(^|\/)\.watchman-cookie-[^/]*$/;

const isInside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * Runs git status, and reads each repo's branches (git for-each-ref), only
 * where something changed. Each worktree is watched with
 * a recursive fs.watch (FSEvents on macOS); a worktree is rescanned when a file
 * in it changes, when its git data does, or when its last status is older than
 * `recheckMs`. Anything that can't be watched is simply scanned every time.
 *
 * A linked worktree keeps its index and HEAD under <main>/.git/worktrees/<name>,
 * so events there are routed back to that worktree. A ref change can move any
 * worktree's ahead/behind count, so it rescans the whole repo; it is also
 * the only thing that changes a repo's branches, so those are read again then.
 */
export function createStatusTracker({
  getStatuses = gitStatuses,
  getBranchRefs = gitBranchRefs,
  watch = fsWatch,
  readGitFile = (path) => readFile(path, 'utf8'),
  now = Date.now,
  recheckMs = RECHECK_MS,
  staggerOf = pathStagger,
} = {}) {
  const watchers = new Map(); // watched root -> FSWatcher
  const scans = new Map(); // worktree path -> { status, scannedAt, seenEvent }
  const running = new Map(); // worktree path -> the git status running for it now
  // Each worktree's own recheck age, between half the interval and all of it, so rechecks don't all come at once.
  const recheckAge = (path) => recheckMs * (1 - RECHECK_SPREAD * staggerOf(path));
  // Events are ordered by a counter, not the clock: a change and a scan can share a millisecond.
  const changedAt = new Map(); // worktree path -> number of the last relevant event
  const refReads = new Map(); // repo main path -> { refs, readAt, seenEvent }
  const refsChangedAt = new Map(); // repo main path -> number of the last event that can move its branches
  // Repos whose worktree list (which worktrees, on which branch) may have changed since it was last taken.
  const listsChanged = new Set();
  let eventCount = 0;
  // Told when a repo's refs or a worktree's HEAD change: a commit, a checkout (see onRefsChanged).
  const refListeners = [];
  /** @type {{ repos: { mainPath: string, worktrees: { path: string }[] }[], worktrees: string[], gitDirs: Map<string, string>, roots: string[] }} */
  let layout = { repos: [], worktrees: [], gitDirs: new Map(), roots: [] };

  const markChanged = (paths, refsOf = /** @type {string | null | undefined} */ (null)) => {
    eventCount += 1;
    paths.forEach((path) => changedAt.set(path, eventCount));
    if (refsOf) refsChangedAt.set(refsOf, eventCount);
  };

  const repoOf = (path) => layout.repos.find((repo) => repo.worktrees.some((w) => w.path === path));
  const repoWorktrees = (repo) => repo?.worktrees.map((w) => w.path) ?? [];

  /** The worktrees an event at `absPath` can affect. */
  function affected(absPath) {
    const repo = layout.repos.find((r) => isInside(absPath, join(r.mainPath, '.git')));
    if (repo) {
      const rel = absPath.slice(join(repo.mainPath, '.git').length + 1);
      if (REPO_WIDE_GIT_PATHS.test(rel)) return repoWorktrees(repo);
      if (WORKTREE_GIT_FILES.test(rel)) return [repo.mainPath];
      const linked = rel.match(LINKED_GIT_PATH);
      if (!linked || !WORKTREE_GIT_FILES.test(linked[2])) return [];
      const owner = layout.gitDirs.get(join(repo.mainPath, '.git', 'worktrees', linked[1]));
      return owner ? [owner] : repoWorktrees(repo);
    }
    if (IGNORED_FILES.test(absPath)) return [];
    // A file in a checkout belongs to the deepest worktree containing it.
    const owner = layout.worktrees
      .filter((path) => isInside(absPath, path))
      .reduce((best, path) => (!best || path.length > best.length ? path : best), /** @type {string | null} */ (null));
    return owner ? [owner] : [];
  }

  /** The repo whose .git an event at `absPath` is in, and the path inside that .git; or nothing. */
  function inGitDir(absPath) {
    const repo = layout.repos.find((r) => isInside(absPath, join(r.mainPath, '.git')));
    return repo ? { mainPath: repo.mainPath, rel: absPath.slice(join(repo.mainPath, '.git').length + 1) } : {};
  }

  /** Anything about the repo under `root` may have changed: rescan it, read its branches and list its worktrees again. */
  function markAllChanged(root) {
    const repo = repoOf(root);
    markChanged(repoWorktrees(repo), repo?.mainPath);
    if (repo) listsChanged.add(repo.mainPath);
  }

  function onEvent(root, filename) {
    if (!filename) {
      markAllChanged(root);
      return;
    }
    const absPath = resolve(root, filename.toString());
    const { mainPath, rel } = inGitDir(absPath);
    markChanged(affected(absPath), mainPath && REPO_WIDE_GIT_PATHS.test(rel) ? mainPath : null);
    if (mainPath && WORKTREE_LIST_PATHS.test(rel)) listsChanged.add(mainPath);
    if (mainPath && (REPO_WIDE_GIT_PATHS.test(rel) || rel === 'HEAD' || /^worktrees\/[^/]+\/HEAD$/.test(rel))) {
      refListeners.forEach((listener) => listener(mainPath));
    }
  }

  function startWatching(root) {
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (_type, filename) => onEvent(root, filename));
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(root);
        markAllChanged(root);
      });
      watcher.unref?.();
      watchers.set(root, watcher);
    } catch {
      // Unwatchable (missing, permissions): isDirty treats it as always changed.
    }
  }

  /** Map each linked worktree's git dir back to the worktree. */
  async function readGitDirs(worktrees) {
    const entries = await Promise.all(worktrees.map(async (path) => {
      try {
        const match = (await readGitFile(join(path, '.git'))).match(/^gitdir:\s*(.+)$/m);
        if (!match) return null;
        const gitDir = match[1].trim();
        return [isAbsolute(gitDir) ? gitDir : resolve(path, gitDir), path];
      } catch {
        return null; // a main checkout's .git is a directory
      }
    }));
    return new Map(entries.filter(Boolean));
  }

  /** Watch the given repos' worktrees, and stop watching any that are gone. */
  async function track(repos) {
    const live = repos.map((repo) => ({
      mainPath: repo.mainPath,
      worktrees: repo.worktrees.filter((w) => !w.prunable && !w.bare),
    }));
    const worktrees = live.flatMap((repo) => repo.worktrees.map((w) => w.path));
    // One recursive watcher per outermost folder; a nested worktree is already covered.
    const roots = [...worktrees]
      .sort((a, b) => a.length - b.length)
      .reduce((kept, path) => (kept.some((root) => isInside(path, root)) ? kept : [...kept, path]), []);
    layout = { repos: live, worktrees, gitDirs: await readGitDirs(worktrees), roots };

    for (const [root, watcher] of watchers) {
      if (!roots.includes(root)) {
        watcher.close();
        watchers.delete(root);
      }
    }
    roots.filter((root) => !watchers.has(root)).forEach(startWatching);
    const known = new Set(worktrees);
    [...scans.keys()].filter((path) => !known.has(path)).forEach((path) => {
      scans.delete(path);
      changedAt.delete(path);
    });
    const knownRepos = new Set(live.map((repo) => repo.mainPath));
    [...refReads.keys()].filter((path) => !knownRepos.has(path)).forEach((path) => {
      refReads.delete(path);
      refsChangedAt.delete(path);
    });
  }

  const isWatched = (path) => layout.roots.some((root) => watchers.has(root) && isInside(path, root));

  function isDirty(path, time) {
    const scan = scans.get(path);
    if (!scan) return true;
    if (!isWatched(path)) return true;
    if (time - scan.scannedAt >= recheckAge(path)) return true;
    // Changed after the last scan started (including during it, which may have missed it).
    return (changedAt.get(path) ?? 0) > scan.seenEvent;
  }

  /**
   * Status for each worktree, in order: cached where nothing changed, fresh
   * otherwise. A worktree already being scanned (several views build at once,
   * as on the first page loads) waits for that scan rather than running git again.
   */
  async function statuses(worktrees) {
    const startedAt = now();
    const seenEvent = eventCount;
    const dirty = worktrees.filter((w) => isDirty(w.path, startedAt));
    const shared = dirty.filter((w) => running.has(w.path)).map((w) => running.get(w.path));
    const mine = dirty.filter((w) => !running.has(w.path));
    const scan = getStatuses(mine).then((fresh) => {
      mine.forEach((w, i) => scans.set(w.path, { status: fresh[i], scannedAt: startedAt, seenEvent }));
    });
    const settled = scan.catch(() => {}).finally(() => mine.forEach((w) => running.get(w.path) === settled && running.delete(w.path)));
    mine.forEach((w) => running.set(w.path, settled));
    await Promise.all([scan, ...shared]);
    // Re-create watchers that failed, so these worktrees stop being scanned every time.
    layout.roots.filter((root) => !watchers.has(root)).forEach(startWatching);
    return worktrees.map((w) => scans.get(w.path)?.status ?? null);
  }

  function refsAreStale(mainPath, time) {
    const read = refReads.get(mainPath);
    if (!read) return true;
    if (!isWatched(join(mainPath, '.git'))) return true;
    if (time - read.readAt >= recheckMs) return true;
    return (refsChangedAt.get(mainPath) ?? 0) > read.seenEvent;
  }

  /**
   * Each repo's branches (name → tip date and subject), in order: kept from the
   * last read until a ref changes, read again otherwise. A failed read gives no
   * branches and isn't kept, so it's tried again next time.
   */
  async function branchRefs(repos) {
    const startedAt = now();
    const seenEvent = eventCount;
    const stale = repos.filter((repo) => refsAreStale(repo.mainPath, startedAt));
    await mapLimit(stale, REFS_CONCURRENCY, async (repo) => {
      try {
        refReads.set(repo.mainPath, { refs: await getBranchRefs(repo.mainPath), readAt: startedAt, seenEvent });
      } catch (error) {
        log.warn(`reading the branches of ${repo.mainPath}`, error);
        refReads.delete(repo.mainPath);
      }
    });
    layout.roots.filter((root) => !watchers.has(root)).forEach(startWatching);
    return repos.map((repo) => refReads.get(repo.mainPath)?.refs ?? new Map());
  }

  /** The repos whose worktree list or origin may have changed since the last call (a branch switch, a worktree added or removed, a config change). */
  function takeWorktreeListChanges() {
    const taken = new Set(listsChanged);
    listsChanged.clear();
    return taken;
  }

  function close() {
    watchers.forEach((watcher) => watcher.close());
    watchers.clear();
  }

  /**
   * Where a worktree's changes are up to: the same value while nothing in it
   * (or its repo's refs) has changed, a new one after. Null for a worktree it
   * doesn't watch, whose changes it could miss.
   */
  const changeMark = (path) => (layout.worktrees.includes(path) && isWatched(path) ? changedAt.get(path) ?? 0 : null);

  /** Call `listener(mainPath)` when one of a repo's refs or HEADs changes, as a commit does; the index and edits don't count. */
  const onRefsChanged = (listener) => { refListeners.push(listener); };

  return {
    track, statuses, branchRefs, takeWorktreeListChanges, onRefsChanged, changeMark, close,
  };
}
