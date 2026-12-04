import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverRepos } from '../src/git.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });

/** A work folder with a repo and a linked worktree beside it, and a symlink to the folder. */
async function workFolder(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sy-repos-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const work = join(base, 'work');
  await mkdir(join(work, 'app'), { recursive: true });
  git(join(work, 'app'), 'init', '-q', '-b', 'main');
  git(join(work, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');
  git(join(work, 'app'), 'worktree', 'add', '-q', '-b', 'feature', join(work, 'app-feature'));
  await symlink(work, join(base, 'link'));
  return { work, link: join(base, 'link') };
}

test('a repo found through a symlinked folder is listed once, with its worktree', async (t) => {
  const { work, link } = await workFolder(t);
  for (const roots of [[link], [work, link]]) {
    const { repos, errors } = await discoverRepos(roots);
    assert.deepEqual(errors, []);
    assert.deepEqual(repos.map((r) => r.mainPath), [join(work, 'app')], JSON.stringify(roots));
    assert.equal(repos[0].worktrees.length, 2);
  }
});
