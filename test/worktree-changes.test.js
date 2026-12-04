import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueWorktreeChanges } from '../src/worktree-changes.js';

/** A gitIn that records what ran and how many ran at once; each call takes a few ms. */
function fakeGit() {
  let running = 0;
  const seen = { most: 0, calls: [] };
  const gitIn = async (dir, args) => {
    running += 1;
    seen.most = Math.max(seen.most, running);
    seen.calls.push([dir, ...args].join(' '));
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return 'ok';
  };
  return { seen, gitIn };
}

test('worktree changes in one repo run one after another: git deletes .git/worktrees when it empties, under another\'s add', async () => {
  const { seen, gitIn } = fakeGit();
  const queued = queueWorktreeChanges(gitIn);
  await Promise.all([
    queued('/w/shop', ['worktree', 'prune']),
    queued('/w/shop', ['worktree', 'add', '--detach', '/w/shop-review-7', 'abc']),
    queued('/w/shop', ['worktree', 'remove', '/w/shop-old']),
  ]);
  assert.equal(seen.most, 1);
});

test('the queue is shared by every module that wraps its git with it', async () => {
  const { seen, gitIn } = fakeGit();
  await Promise.all([
    queueWorktreeChanges(gitIn)('/w/shop', ['worktree', 'add', '/w/shop-a', 'a']),
    queueWorktreeChanges(gitIn)('/w/shop', ['worktree', 'add', '/w/shop-b', 'b']),
  ]);
  assert.equal(seen.most, 1);
});

test('other repos, and other git commands, are not held up', async () => {
  const { seen, gitIn } = fakeGit();
  const queued = queueWorktreeChanges(gitIn);
  await Promise.all([queued('/w/shop', ['worktree', 'add', '/w/shop-a', 'a']), queued('/w/blog', ['worktree', 'add', '/w/blog-a', 'a'])]);
  assert.equal(seen.most, 2);
  const other = fakeGit();
  const queuedOther = queueWorktreeChanges(other.gitIn);
  await Promise.all([queuedOther('/w/shop', ['worktree', 'add', '/w/shop-c', 'c']), queuedOther('/w/shop', ['worktree', 'list', '--porcelain']), queuedOther('/w/shop', ['fetch', 'origin'])]);
  assert.equal(other.seen.most, 3);
});

test('passes its options through and returns what git said', async () => {
  const calls = [];
  const queued = queueWorktreeChanges(async (dir, args, options) => { calls.push(options); return 'done'; });
  assert.equal(await queued('/w/shop', ['worktree', 'add', '/w/shop-a', 'a'], { timeout: 5 }), 'done');
  assert.deepEqual(calls, [{ timeout: 5 }]);
});
