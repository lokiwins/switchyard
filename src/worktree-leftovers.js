import { readdir, readFile, realpath, rename, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ActionError, messageOf } from './errors.js';
import { log } from './log.js';
import { run } from './exec.js';

/*
 * Worktrees that came apart, which happens when one is deleted or removed outside switchyard:
 * - A git entry whose folder is gone. git lists it as prunable; `git worktree prune` drops it, and nothing
 *   else: the branch and its commits stay. That's done on its own, but only when every such entry in the repo
 *   is really gone: a worktree that was moved (its .git still points at its entry) is repaired instead, and a
 *   repo with one whose folder's parent is missing (a disk not plugged in) isn't pruned at all.
 * - A folder git no longer knows: beside a repo, named like its worktrees (<repo>-…), with a .git pointing at
 *   a git entry that's gone, or no .git but some of the repo's own top-level files or a branch's name. What's
 *   in it can't be checked (git can't tell what's uncommitted), so these are only listed, and moved to the
 *   Trash when you click.
 * A Claude session still running in a folder that's gone is flagged on its own (see state.js), not ended.
 */

/** @typedef {{ path: string, repo: string, mainPath: string, reason: 'no-git' | 'broken-git', modifiedAt: number | null }} Leftover */

const isInside = (dir, path) => path === dir || Boolean(path?.startsWith(`${dir}/`));
/** A repo's local branch names. */
export const branchesIn = async (mainPath) => (await run('git', ['-C', mainPath, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean);

const isMissing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

/** The gitdir a linked worktree's .git file points at, as an absolute path; null if the file says none. */
export async function gitdirOf(dotGit, read = readFile) {
  const line = (await read(dotGit, 'utf8')).split('\n').find((l) => l.startsWith('gitdir:'));
  if (!line) return null;
  const target = line.slice('gitdir:'.length).trim();
  return isAbsolute(target) ? target : resolve(dirname(dotGit), target);
}

/**
 * What `dir` is to git: 'main' (a .git folder, or a link to one), 'linked' (a .git file whose entry is there),
 * 'broken' (a .git file whose entry is gone), null (no .git), or 'unknown' when it couldn't be read: that one
 * is neither a leftover nor left out of the repos (git is asked about it as before).
 * @returns {Promise<'main' | 'linked' | 'broken' | 'unknown' | null>}
 */
export async function gitKind(dir, fs = { stat, readFile }) {
  let info;
  try {
    info = await fs.stat(join(dir, '.git'));
  } catch (error) {
    return isMissing(error) ? null : 'unknown';
  }
  if (info.isDirectory()) return 'main';
  let gitdir;
  try {
    gitdir = await gitdirOf(join(dir, '.git'), fs.readFile);
  } catch {
    return 'unknown';
  }
  if (!gitdir) return 'broken';
  try {
    await fs.stat(gitdir);
    return 'linked';
  } catch (error) {
    return isMissing(error) ? 'broken' : 'unknown';
  }
}

/** The repo a folder's name says it's a worktree of: the longest `<repo>-` its name starts with, beside that repo. */
function ownerOf(root, name, repos) {
  return repos
    .filter((repo) => dirname(repo.mainPath) === root && name.startsWith(`${repo.name}-`))
    .reduce((best, repo) => (!best || repo.name.length > best.name.length ? repo : best), null);
}

/**
 * Whether a folder with no .git looks like it was a worktree of `repo`: it holds some of the files at the top
 * of the repo's main checkout, or its name ends in one of the repo's branches (as task worktrees are named).
 * A folder of notes that only shares the repo's name prefix is left alone.
 */
async function looksLikeCheckout(path, repo, branches, fs) {
  const rest = basename(path).slice(repo.name.length + 1);
  if (branches.some((branch) => branch === rest || branch.split('/').pop() === rest)) return true;
  const names = (dir) => fs.readdir(dir).then((list) => new Set(list.filter((n) => !n.startsWith('.'))), () => new Set());
  const [inside, main] = await Promise.all([names(path), names(repo.mainPath)]);
  return [...inside].some((name) => main.has(name));
}

/**
 * The leftover worktree folders in the roots (see the top of this file). Only folders directly in a root,
 * beside the repo they're named after, that aren't one of its worktrees.
 * @param {(mainPath: string) => Promise<string[]>} [branchesOf] The repo's local branch names.
 * @returns {Promise<Leftover[]>}
 */
export async function findLeftovers(roots, repos, branchesOf = branchesIn, fs = { readFile, readdir, realpath, stat }) {
  const known = new Set(repos.flatMap((repo) => [repo.mainPath, ...repo.worktrees.map((w) => w.path)]));
  const branches = new Map();
  const branchesFor = (repo) => {
    if (!branches.has(repo.mainPath)) branches.set(repo.mainPath, branchesOf(repo.mainPath).catch(() => []));
    return branches.get(repo.mainPath);
  };
  const perRoot = await Promise.all(roots.map(async (given) => {
    const root = await fs.realpath(given).catch(() => given);
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    const found = await Promise.all(entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(async (entry) => {
        const path = join(root, entry.name);
        const repo = ownerOf(root, entry.name, repos);
        if (!repo || known.has(path)) return null;
        const kind = await gitKind(path, fs);
        if (kind !== 'broken' && kind !== null) return null;
        if (kind === null && !await looksLikeCheckout(path, repo, await branchesFor(repo), fs)) return null;
        const modifiedAt = await fs.stat(path).then((info) => info.mtimeMs, () => null);
        return { path, repo: repo.name, mainPath: repo.mainPath, reason: kind === 'broken' ? 'broken-git' : 'no-git', modifiedAt };
      }));
    return found.filter(Boolean);
  }));
  return perRoot.flat().sort((a, b) => a.path.localeCompare(b.path));
}

/** Each of the repo's worktree entries, by the folder it's for: path -> its entry's folder in .git/worktrees. */
async function entriesOf(mainPath, fs) {
  const admin = join(mainPath, '.git', 'worktrees');
  const names = await fs.readdir(admin).catch(() => []);
  const pairs = await Promise.all(names.map(async (name) => {
    const dotGit = await fs.readFile(join(admin, name, 'gitdir'), 'utf8').then((text) => text.trim(), () => null);
    return dotGit ? [dirname(dotGit), join(admin, name)] : null;
  }));
  return new Map(pairs.filter(Boolean));
}

/** Folders beside the repo whose .git still points at `entry`: the worktree, moved. */
async function movedTo(mainPath, entry, fs) {
  const parent = dirname(mainPath);
  const names = await fs.readdir(parent).catch(() => []);
  const found = await Promise.all(names.map(async (name) => {
    const gitdir = await gitdirOf(join(parent, name, '.git'), fs.readFile).catch(() => null);
    return gitdir && resolve(gitdir) === resolve(entry) ? join(parent, name) : null;
  }));
  return found.filter(Boolean);
}

/**
 * Tidy git's entries for folders that are gone (git lists them as prunable; a locked one never is). A worktree
 * that was moved is repaired where it is now; then, if every entry left is for a folder that's really gone
 * (its parent folder is there), the repo is pruned. Gives the main paths of the repos changed, whose worktree
 * lists are then out of date.
 */
export async function pruneMissing(repos, gitIn, fs = { readdir, readFile, exists: existsSync }) {
  const stale = repos.filter((repo) => repo.worktrees.some((w) => w.prunable && !w.locked));
  const changed = await Promise.all(stale.map(async (repo) => {
    const gone = repo.worktrees.filter((w) => w.prunable && !w.locked).map((w) => w.path);
    try {
      const entries = await entriesOf(repo.mainPath, fs);
      const targets = await Promise.all(gone.map((path) => (entries.has(path) ? movedTo(repo.mainPath, entries.get(path), fs) : [])));
      const moved = targets.flat();
      for (const path of moved) {
        await gitIn(repo.mainPath, ['worktree', 'repair', path]);
        log.info(`repaired the worktree moved to ${path}`);
      }
      const left = gone.filter((_, i) => targets[i].length === 0);
      if (left.length === 0) return moved.length > 0 ? repo.mainPath : null;
      const unreachable = left.filter((path) => !fs.exists(dirname(path)));
      if (unreachable.length > 0) {
        log.warn(`not pruning ${repo.mainPath}'s worktree entries`, new Error(`these may be on a disk that isn't there: ${unreachable.join(', ')}`));
        return moved.length > 0 ? repo.mainPath : null;
      }
      await gitIn(repo.mainPath, ['worktree', 'prune']);
      log.info(`pruned git's entries for folders that are gone: ${left.join(', ')}`);
      return repo.mainPath;
    } catch (error) {
      log.warn(`tidying ${repo.mainPath}'s worktree entries`, error);
      return null;
    }
  }));
  return changed.filter(Boolean);
}

/** A name in the Trash that isn't taken: the folder's own, or with the time added, as Finder does. */
function trashName(trash, name, exists, now) {
  if (!exists(join(trash, name))) return join(trash, name);
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  return join(trash, `${name} ${stamp}`);
}

/**
 * Move a leftover folder to the Trash, which you can empty or put it back from. Everything is checked
 * again when you click, not taken from the page: it's still a leftover now, and no Claude session runs in it.
 */
export function createLeftoverService({
  stateService, config,
  find = findLeftovers,
  move = rename,
  exists = existsSync,
  trash = join(homedir(), '.Trash'),
  now = Date.now,
}) {
  async function removeLeftover(body) {
    const path = body?.path;
    if (typeof path !== 'string' || !isAbsolute(path)) throw new ActionError(400, 'Expected { path: "<folder path>" }');
    const [state, sessions] = await Promise.all([stateService.getState({ force: true }), stateService.getSessions({ force: true })]);
    const leftover = (await find(config.roots, state.repos)).find((l) => l.path === path);
    if (!leftover) throw new ActionError(404, "That folder isn't a leftover worktree folder");
    if (sessions.liveSessions.some((s) => isInside(path, s.cwd))) throw new ActionError(409, 'A Claude session is still running in it; end it first');
    const to = trashName(trash, basename(path), exists, now);
    try {
      await move(path, to);
    } catch (error) {
      throw new ActionError(409, /** @type {NodeJS.ErrnoException} */ (error)?.code === 'EXDEV'
        ? `${path} is on another disk than the Trash; remove it yourself`
        : `Could not move ${path} to the Trash: ${messageOf(error)}`);
    }
    log.info(`moved the leftover folder ${path} to ${to}`);
    await stateService.rediscover();
    return { removed: path, trashedAs: to };
  }

  return { removeLeftover };
}
