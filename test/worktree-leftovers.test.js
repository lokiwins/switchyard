import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSwrCache } from '../src/cache.js';
import { discoverRepos, listWorktrees } from '../src/git.js';
import { createStateService } from '../src/state.js';
import { createStatusTracker } from '../src/status-tracker.js';
import { createLeftoverService, findLeftovers, gitKind, pruneMissing } from '../src/worktree-leftovers.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' }).toString();
const gitIn = async (dir, args) => git(dir, ...args);

/**
 * A work folder: repo `app` (with src/) and its worktree app-feat; leftovers app-gone (no .git, holds src/
 * as app does) and app-broken (a .git file whose entry is gone); an unrelated folder; repo `app-api`, whose
 * name starts like app's worktrees; and app-api-old, a folder of its own that only shares app-api's prefix.
 */
async function workFolder(t) {
  const work = await realpath(await mkdtemp(join(tmpdir(), 'sy-leftovers-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const app = join(work, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', app]);
  await mkdir(join(app, 'src'));
  await writeFile(join(app, 'src', 'index.js'), '');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'init');
  git(app, 'worktree', 'add', '-q', join(work, 'app-feat'), '-b', 'feat');
  execFileSync('git', ['init', '-q', '-b', 'main', join(work, 'app-api')]);
  git(join(work, 'app-api'), 'commit', '-q', '--allow-empty', '-m', 'init');
  await mkdir(join(work, 'app-gone', 'src'), { recursive: true });
  await mkdir(join(work, 'app-broken'));
  await writeFile(join(work, 'app-broken', '.git'), `gitdir: ${join(app, '.git', 'worktrees', 'app-broken')}\n`);
  await mkdir(join(work, 'notes'));
  await mkdir(join(work, 'app-api-old'));
  return { work, app };
}

test('a folder whose .git points at a gone entry is "broken"; a worktree is "linked", a repo "main", a plain folder null', async (t) => {
  const { work, app } = await workFolder(t);
  assert.equal(await gitKind(app), 'main');
  assert.equal(await gitKind(join(work, 'app-feat')), 'linked');
  assert.equal(await gitKind(join(work, 'app-broken')), 'broken');
  assert.equal(await gitKind(join(work, 'app-gone')), null);
});

test('discovery leaves out a folder whose .git points at a gone entry, without an error', async (t) => {
  const { work } = await workFolder(t);
  const { repos, errors } = await discoverRepos([work]);
  assert.deepEqual(errors, []);
  assert.deepEqual(repos.map((r) => r.name).sort(), ['app', 'app-api']);
});

test('leftovers are the folders named like a repo\'s worktrees that git no longer knows, each put with the repo its name is longest like', async (t) => {
  const { work } = await workFolder(t);
  const { repos } = await discoverRepos([work]);
  const found = await findLeftovers([work], repos);
  assert.deepEqual(found.map(({ path, repo, reason }) => ({ path, repo, reason })), [
    { path: join(work, 'app-broken'), repo: 'app', reason: 'broken-git' },
    { path: join(work, 'app-gone'), repo: 'app', reason: 'no-git' },
  ]);
  assert.ok(found.every((l) => typeof l.modifiedAt === 'number'));
});

test('a folder with no .git and none of the repo\'s files counts as a leftover only when its name ends in one of its branches', async (t) => {
  const { work, app } = await workFolder(t);
  git(app, 'branch', 'sy-abc123-fix-login');
  await mkdir(join(work, 'app-sy-abc123-fix-login'));
  await mkdir(join(work, 'app-notes'));
  const { repos } = await discoverRepos([work]);
  const paths = (await findLeftovers([work], repos)).map((l) => l.path);
  assert.ok(paths.includes(join(work, 'app-sy-abc123-fix-login')));
  assert.ok(!paths.includes(join(work, 'app-notes')));
});

test('a repo whose .git is a link to a git folder is a repo, not a leftover', async (t) => {
  const { work, app } = await workFolder(t);
  await mkdir(join(work, 'app-mirror'));
  await symlink(join(app, '.git'), join(work, 'app-mirror', '.git'));
  assert.equal(await gitKind(join(work, 'app-mirror')), 'main');
  const { repos } = await discoverRepos([work]);
  assert.ok(!(await findLeftovers([work], repos)).some((l) => l.path === join(work, 'app-mirror')));
});

test('a worktree that was moved is repaired where it is now, not pruned, and its work stays a worktree', async (t) => {
  const { work, app } = await workFolder(t);
  await writeFile(join(work, 'app-feat', 'wip.txt'), 'unsaved');
  await rename(join(work, 'app-feat'), join(work, 'app-feat2'));
  const repo = { name: 'app', mainPath: app, worktrees: await listWorktrees(app) };
  assert.deepEqual(await pruneMissing([repo], gitIn), [app]);
  assert.deepEqual((await listWorktrees(app)).map((w) => [w.path, w.prunable]), [[app, false], [join(work, 'app-feat2'), false]]);
  const { repos } = await discoverRepos([work]);
  assert.ok(!(await findLeftovers([work], repos)).some((l) => l.path === join(work, 'app-feat2')));
});

test('nothing is pruned while a missing worktree\'s parent folder is missing too, as on a disk not plugged in', async (t) => {
  const { app } = await workFolder(t);
  const calls = [];
  const spy = async (dir, args) => { calls.push(args.join(' ')); return ''; };
  const offline = { path: '/Volumes/NotThere/app-usb', prunable: true, locked: false };
  assert.deepEqual(await pruneMissing([{ name: 'app', mainPath: app, worktrees: [{ path: app }, offline] }], spy), []);
  assert.deepEqual(calls, []);
});

test('a git entry whose folder was deleted is pruned; its branch stays', async (t) => {
  const { work, app } = await workFolder(t);
  await rm(join(work, 'app-feat'), { recursive: true, force: true });
  const repo = { name: 'app', mainPath: app, worktrees: await listWorktrees(app) };
  assert.equal(repo.worktrees.find((w) => w.path === join(work, 'app-feat'))?.prunable, true);
  assert.deepEqual(await pruneMissing([repo], gitIn), [app]);
  assert.deepEqual((await listWorktrees(app)).map((w) => w.path), [app]);
  assert.match(git(app, 'branch', '--list', 'feat'), /feat/);
});

test('nothing is pruned where no entry is missing, nor for a locked one', async (t) => {
  const { app } = await workFolder(t);
  const calls = [];
  const spy = async (dir, args) => { calls.push(args.join(' ')); return ''; };
  const locked = { path: '/w/app-usb', prunable: true, locked: true };
  assert.deepEqual(await pruneMissing([{ name: 'app', mainPath: app, worktrees: [{ path: app }, locked] }], spy), []);
  assert.deepEqual(calls, []);
});

test('the board prunes missing entries itself, lists the leftovers, and flags a session whose folder is gone', async (t) => {
  const { work, app } = await workFolder(t);
  await rm(join(work, 'app-feat'), { recursive: true, force: true });
  const sessions = [
    { sessionId: 'gone', cwd: join(work, 'app-feat'), status: 'idle', statusUpdatedAt: 0 },
    { sessionId: 'leftover', cwd: join(work, 'app-gone', 'src'), status: 'idle', statusUpdatedAt: 0 },
    { sessionId: 'fine', cwd: app, status: 'idle', statusUpdatedAt: 0 },
  ];
  const agents = {
    liveSessions: async () => sessions, latestSession: async () => null, recentSessions: async () => [], endedSessions: async () => [],
  };
  const statusTracker = createStatusTracker({ watch: () => { throw new Error('not watched in this test'); } });
  const service = createStateService({ config: { roots: [work] }, agents, cache: createSwrCache(), statusTracker, watchRoot: () => { throw new Error('unwatchable'); } });
  const data = await service.refreshSessions();
  assert.deepEqual(data.repos.find((r) => r.mainPath === app).worktrees.map((w) => w.path), [app]);
  assert.deepEqual(data.leftoverFolders.map((l) => l.path), [join(work, 'app-broken'), join(work, 'app-gone')]);
  assert.deepEqual(Object.fromEntries(data.liveSessions.map((s) => [s.sessionId, s.folderGone])), { gone: true, leftover: true, fine: false });
});

async function trashSetup(t, { live = () => [] } = {}) {
  const { work } = await workFolder(t);
  const trash = join(work, '.Trash');
  await mkdir(trash);
  const { repos } = await discoverRepos([work]);
  let rediscovered = 0;
  const stateService = {
    getState: async () => ({ repos }),
    getSessions: async () => ({ liveSessions: live(work) }),
    rediscover: async () => { rediscovered += 1; },
  };
  const service = createLeftoverService({ stateService, config: { roots: [work] }, trash, now: () => Date.UTC(2026, 11, 15) });
  return { work, trash, service, rediscovered: () => rediscovered };
}

test('Move to Trash moves a leftover folder into the Trash, under another name when that one is taken', async (t) => {
  const { work, trash, service, rediscovered } = await trashSetup(t);
  await mkdir(join(trash, 'app-gone'));
  const result = await service.removeLeftover({ path: join(work, 'app-gone') });
  assert.equal(result.trashedAs, join(trash, 'app-gone 2026-12-15T00-00-00-000Z'));
  assert.equal(existsSync(join(work, 'app-gone')), false);
  assert.equal(existsSync(join(result.trashedAs, 'src')), true);
  assert.equal(rediscovered(), 1);
});

test('Move to Trash refuses a worktree, a repo, an unrelated folder and a relative path', async (t) => {
  const { work, service } = await trashSetup(t);
  for (const path of [join(work, 'app-feat'), join(work, 'app'), join(work, 'notes'), join(work, 'app-api-old')]) {
    await assert.rejects(service.removeLeftover({ path }), (error) => error.status === 404, path);
    assert.equal(existsSync(path), true);
  }
  await assert.rejects(service.removeLeftover({ path: 'app-gone' }), (error) => error.status === 400);
});

test('Move to Trash refuses a leftover a Claude session still runs in', async (t) => {
  const { work, service } = await trashSetup(t, { live: (dir) => [{ sessionId: 's', cwd: join(dir, 'app-gone', 'src') }] });
  await assert.rejects(service.removeLeftover({ path: join(work, 'app-gone') }), (error) => error.status === 409 && /still running/.test(error.message));
  assert.equal(existsSync(join(work, 'app-gone')), true);
});
