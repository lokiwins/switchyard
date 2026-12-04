import { createKeyedQueue } from './keyed-queue.js';

/*
 * git can't be trusted to change one repo's worktrees from two commands at once: `worktree add` makes
 * .git/worktrees, then reads it back, and a `worktree prune` or `remove` that empties it deletes it in
 * between ("Invalid path '…/.git/worktrees'"). So every module's worktree changes in a repo take turns.
 */

// One queue for all of switchyard, keyed by the repo's main checkout, which is where every change is run.
const changes = createKeyedQueue();
const CHANGES = new Set(['add', 'remove', 'prune', 'move', 'repair']);

const isWorktreeChange = (args) => args[0] === 'worktree' && CHANGES.has(args[1]);

/** @typedef {(dir: string, args: string[], options?: any) => Promise<string>} GitIn */

/**
 * `gitIn(dir, args, options)` with its worktree changes in `dir` queued behind any others there; anything else runs at once.
 * @param {GitIn} gitIn
 * @returns {GitIn}
 */
export function queueWorktreeChanges(gitIn) {
  return (dir, args, options) => (isWorktreeChange(args) ? changes(dir, () => gitIn(dir, args, options)) : gitIn(dir, args, options));
}
