import { ActionError, messageOf } from './errors.js';
import { run } from './exec.js';

/*
 * merge_worker (see lead-tools.js): a worker's branch merged into its lead's,
 * in the lead's worktree. A lead outside switchyard may have no shell to tidy
 * up after git, so nothing is left half done: uncommitted changes on either
 * side stop it before anything is touched, and a conflict is backed out
 * (git merge --abort) with the files that conflict listed, for the lead to
 * hand back to the worker.
 */

// A merge runs the repo's own hooks, which can take a while.
const MERGE_TIMEOUT_MS = 120_000;
const MAX_LISTED = 20;
const SHORTSTAT = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;

const gitIn = (path, args, options = {}) => run('git', ['-C', path, ...args], options);
const lines = (text) => text.split('\n').filter(Boolean);

/** Uncommitted changes in a worktree, as `git status --porcelain` lines; `untracked` says whether new files count. */
const uncommitted = async (path, untracked) => lines(await gitIn(path, ['status', '--porcelain=v1', `--untracked-files=${untracked ? 'normal' : 'no'}`]));

/** The first few, and how many more. */
const listed = (items) => items.slice(0, MAX_LISTED).join(', ') + (items.length > MAX_LISTED ? ` and ${items.length - MAX_LISTED} more` : '');
/** A porcelain line's file name. */
const fileOf = (line) => line.slice(3);

async function isMerging(path) {
  return gitIn(path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(() => true, () => false);
}

/** Back out of a merge git stopped in the middle of, if it did. */
async function abortIfMerging(path) {
  if (await isMerging(path)) await gitIn(path, ['merge', '--abort']);
}

function parseShortstat(text) {
  const [, files, insertions, deletions] = SHORTSTAT.exec(text) ?? [];
  return { files: Number(files ?? 0), insertions: Number(insertions ?? 0), deletions: Number(deletions ?? 0) };
}

/** Refuse when either worktree has changes that aren't committed: the lead's would be mixed in, the worker's left behind. */
async function checkClean({ leadPath, workerPath }) {
  const lead = await uncommitted(leadPath, false);
  if (lead.length > 0) {
    throw new ActionError(409, `Your worktree (${leadPath}) has changes not committed yet (${listed(lead.map(fileOf))}); commit or stash them, then merge`);
  }
  const worker = await uncommitted(workerPath, true);
  if (worker.length > 0) {
    throw new ActionError(409, `The worker has work not committed yet (${listed(worker.map(fileOf))}); ask it to commit (message_worker), then merge`);
  }
}

/**
 * Merge `workerBranch` into the branch checked out at `leadPath`, with a merge commit saying `message`.
 * @param {{ leadPath: string, workerPath: string, workerBranch: string, message: string }} args
 * @returns {Promise<{ merged: true, commit: string, changes: { files: number, insertions: number, deletions: number } }
 *   | { merged: false, reason: string, conflicts?: string[] }>}
 */
export async function mergeWorkerBranch({ leadPath, workerPath, workerBranch, message }) {
  await checkClean({ leadPath, workerPath });
  const ahead = Number((await gitIn(leadPath, ['rev-list', '--count', `HEAD..${workerBranch}`])).trim());
  if (ahead === 0) return { merged: false, reason: `Nothing to merge: ${workerBranch} has no commits your branch doesn't have` };
  try {
    await gitIn(leadPath, ['merge', '--no-ff', '--no-edit', '-m', message, workerBranch], { timeout: MERGE_TIMEOUT_MS });
  } catch (error) {
    const conflicts = lines(await gitIn(leadPath, ['diff', '--name-only', '--diff-filter=U']).catch(() => ''));
    await abortIfMerging(leadPath);
    if (conflicts.length === 0) throw new ActionError(409, `git would not merge ${workerBranch}: ${messageOf(error)}`);
    return {
      merged: false,
      conflicts,
      reason: `${workerBranch} conflicts with your branch, so nothing was merged. Ask the worker to merge your branch into its own `
        + 'and resolve the conflicts, then merge again.',
    };
  }
  const commit = (await gitIn(leadPath, ['rev-parse', '--short', 'HEAD'])).trim();
  const changes = parseShortstat(await gitIn(leadPath, ['diff', '--shortstat', 'HEAD^1', 'HEAD']));
  return { merged: true, commit, changes };
}
