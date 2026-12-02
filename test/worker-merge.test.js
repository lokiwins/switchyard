import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeWorkerBranch } from '../src/worker-merge.js';

// Merge commits need someone to be by; CI machines have no git identity set.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const commitFile = (cwd, file, text, message = `edit ${file}`) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', message);
};

/** A repo with the lead's worktree (branch lead) and the worker's (branch worker, off lead). */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'switchyard-merge-'));
  const main = join(root, 'shop');
  git(root, 'init', '-q', '-b', 'main', main);
  commitFile(main, 'README.md', '# shop\n', 'init');
  const leadPath = join(root, 'shop-lead');
  const workerPath = join(root, 'shop-worker');
  git(main, 'worktree', 'add', '-q', '-b', 'lead', leadPath);
  git(main, 'worktree', 'add', '-q', '-b', 'worker', workerPath, 'lead');
  const merge = () => mergeWorkerBranch({ leadPath, workerPath, workerBranch: 'worker', message: 'Merge sy-wrk001: Write the docs' });
  return { leadPath, workerPath, merge };
}

const head = (cwd) => git(cwd, 'rev-parse', 'HEAD');
const merging = (cwd) => {
  try {
    git(cwd, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    return true;
  } catch {
    return false;
  }
};

test('a worker\'s commits are merged into the lead\'s branch, with a merge commit that names the worker', async () => {
  const { leadPath, workerPath, merge } = setup();
  commitFile(workerPath, 'CONTRIBUTING.md', 'How to help\n');
  commitFile(leadPath, 'LICENSE', 'MIT\n');
  const result = await merge();
  assert.equal(result.merged, true);
  assert.equal(result.commit, git(leadPath, 'rev-parse', '--short', 'HEAD'));
  assert.deepEqual(result.changes, { files: 1, insertions: 1, deletions: 0 });
  assert.equal(git(leadPath, 'log', '-1', '--format=%s'), 'Merge sy-wrk001: Write the docs');
  assert.equal(git(leadPath, 'show', 'HEAD:CONTRIBUTING.md'), 'How to help');
});

test('nothing new on the worker\'s branch: nothing is merged, and it says so', async () => {
  const { leadPath, merge } = setup();
  const before = head(leadPath);
  const result = await merge();
  assert.equal(result.merged, false);
  assert.match(result.reason, /nothing/i);
  assert.equal(head(leadPath), before);
});

test('a conflict is backed out: the lead\'s branch is as it was, and the files that conflict are listed', async () => {
  const { leadPath, workerPath, merge } = setup();
  commitFile(workerPath, 'README.md', '# shop, by the worker\n');
  commitFile(leadPath, 'README.md', '# shop, by the lead\n');
  const before = head(leadPath);
  const result = await merge();
  assert.equal(result.merged, false);
  assert.deepEqual(result.conflicts, ['README.md']);
  assert.match(result.reason, /conflict/i);
  assert.equal(head(leadPath), before);
  assert.equal(merging(leadPath), false);
  assert.equal(git(leadPath, 'status', '--porcelain'), '');
});

test('the lead\'s uncommitted changes stop it before anything is touched', async () => {
  const { leadPath, workerPath, merge } = setup();
  commitFile(workerPath, 'CONTRIBUTING.md', 'How to help\n');
  writeFileSync(join(leadPath, 'README.md'), '# half done\n');
  const before = head(leadPath);
  await assert.rejects(merge(), (error) => error.status === 409 && /your worktree/i.test(error.message) && /README\.md/.test(error.message));
  assert.equal(head(leadPath), before);
});

test('the worker\'s work not committed yet stops it too: the lead asks the worker to commit first', async () => {
  const { leadPath, workerPath, merge } = setup();
  commitFile(workerPath, 'CONTRIBUTING.md', 'How to help\n');
  writeFileSync(join(workerPath, 'NOTES.md'), 'not added\n');
  const before = head(leadPath);
  await assert.rejects(merge(), (error) => error.status === 409 && /not committed/.test(error.message) && /NOTES\.md/.test(error.message));
  assert.equal(head(leadPath), before);
});

test('a merge git refuses for another reason is reported, and leaves nothing half done', async () => {
  const { leadPath, workerPath, merge } = setup();
  commitFile(workerPath, 'CONTRIBUTING.md', 'From the worker\n');
  // An untracked file in the lead's worktree that the merge would overwrite.
  writeFileSync(join(leadPath, 'CONTRIBUTING.md'), 'untracked\n');
  const before = head(leadPath);
  await assert.rejects(merge(), (error) => error.status === 409 && /CONTRIBUTING\.md/.test(error.message));
  assert.equal(head(leadPath), before);
  assert.equal(merging(leadPath), false);
});
