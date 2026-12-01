import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseWorktree, closeHubTask, createHubTask, deleteHubTask } from '../src/hub-actions.js';

const nothingDone = () => ({ ended: [], hidden: 0, removed: [], choices: [], errors: [] });

/** Stand-in services: each task's cleanup is given by `cleanups[id]`, and every call is recorded. */
function services({ cleanups = {}, choice = {} } = {}) {
  const calls = [];
  const task = (id) => ({ id, title: `Task ${id}` });
  return {
    calls,
    taskHub: {
      closeWithSubtasks: async (body) => { calls.push(['close', body]); return [task('t1'), task('t2'), task('t3')]; },
      removeWithSubtasks: async (body) => { calls.push(['remove', body]); return [task('t1'), task('t2')]; },
      create: async (body, extra) => { calls.push(['create', body, extra]); return { id: 'new', ...body }; },
    },
    taskCleanup: {
      afterClose: async (t) => { calls.push(['afterClose', t.id]); return { ...nothingDone(), ...cleanups[t.id] }; },
      choose: async (body) => { calls.push(['choose', body]); return choice; },
    },
    taskSources: { attach: async (from) => { calls.push(['attach', from]); return [{ path: '/code/shop-fix' }]; } },
    stateService: {
      rediscover: async () => { calls.push(['rediscover']); },
      sessionsRemoved: () => { calls.push(['sessionsRemoved']); },
    },
  };
}

const named = (calls, name) => calls.filter(([call]) => call === name);

test('closing a task closes its subtasks and puts away all their work, summed into one answer', async () => {
  const s = services({
    cleanups: {
      t1: { ended: ['s1'], hidden: 1, removed: ['/code/a'] },
      t3: { ended: ['s3'], hidden: 2, choices: [{ path: '/code/c' }], errors: ['could not end s4'] },
    },
  });
  const result = await closeHubTask(s, { id: 't1', as: 'done' });
  assert.equal(result.id, 't1');
  assert.equal(result.subtasksClosed, 2);
  assert.deepEqual(result.cleanup, {
    ended: ['s1', 's3'], hidden: 3, removed: ['/code/a'], choices: [{ path: '/code/c' }], errors: ['could not end s4'],
  });
  assert.deepEqual(named(s.calls, 'afterClose').map(([, id]) => id), ['t1', 't2', 't3'], 'each task, in order');
  assert.equal(named(s.calls, 'rediscover').length, 1, 'a worktree went, so the worktree list is found again');
  assert.equal(named(s.calls, 'sessionsRemoved').length, 1);
});

test('when no worktree went, the worktrees are not looked for again (a git call per repo), but the lists still update', async () => {
  const s = services({ cleanups: { t1: { ended: ['s1'] } } });
  await closeHubTask(s, { id: 't1', as: 'dropped' });
  assert.equal(named(s.calls, 'rediscover').length, 0);
  assert.equal(named(s.calls, 'sessionsRemoved').length, 1);
});

test('deleting a task puts its work and its subtasks\' away, and says how many subtasks went', async () => {
  const s = services({ cleanups: { t2: { removed: ['/code/b'] } } });
  const result = await deleteHubTask(s, { id: 't1' });
  assert.deepEqual(result, { removed: 't1', subtasksRemoved: 1, cleanup: { ...nothingDone(), removed: ['/code/b'] } });
  assert.deepEqual(named(s.calls, 'afterClose').map(([, id]) => id), ['t1', 't2']);
  assert.equal(named(s.calls, 'rediscover').length, 1);
});

test('a waiting worktree deleted refreshes the worktree list; kept, nothing is looked for again', async () => {
  const deleted = services({ choice: { removed: '/code/a' } });
  assert.deepEqual(await chooseWorktree(deleted, { path: '/code/a', keep: false }), { removed: '/code/a' });
  assert.equal(named(deleted.calls, 'rediscover').length, 1);

  const kept = services({ choice: { kept: '/code/a' } });
  await chooseWorktree(kept, { path: '/code/a', keep: true });
  assert.equal(named(kept.calls, 'rediscover').length, 0);
  assert.equal(named(kept.calls, 'sessionsRemoved').length, 0);
});

test('a task made from a session or worktree is saved with that work attached; one typed in has none', async () => {
  const from = services();
  await createHubTask(from, { title: 'Fix login', from: { worktree: '/code/shop-fix' } });
  assert.deepEqual(named(from.calls, 'attach'), [['attach', { worktree: '/code/shop-fix' }]]);
  assert.deepEqual(named(from.calls, 'create')[0][2], { attached: [{ path: '/code/shop-fix' }] });

  const typed = services();
  await createHubTask(typed, { title: 'Fix login' });
  assert.deepEqual(named(typed.calls, 'attach'), []);
  assert.deepEqual(named(typed.calls, 'create')[0][2], { attached: [] });
});

test("closing or deleting a task forgets its and its subtasks' lead and worker files (one holds a token)", async () => {
  const forgotten = [];
  const files = (kind) => ({ forget: async (id) => { forgotten.push(`${kind}:${id}`); } });
  const closed = services();
  closed.taskFiles = [files('leads'), files('workers')];
  await closeHubTask(closed, { id: 't1', as: 'done' });
  assert.deepEqual(forgotten, ['leads:t1', 'workers:t1', 'leads:t2', 'workers:t2', 'leads:t3', 'workers:t3']);

  forgotten.length = 0;
  const deleted = services();
  deleted.taskFiles = [files('leads')];
  await deleteHubTask(deleted, { id: 't1' });
  assert.deepEqual(forgotten, ['leads:t1', 'leads:t2']);
});

test("a task's files that can't be removed are said in its cleanup, and the rest still go", async () => {
  const s = services();
  s.taskFiles = [{ forget: async (id) => { if (id === 't2') throw new Error('EACCES'); } }];
  const result = await closeHubTask(s, { id: 't1', as: 'done' });
  assert.deepEqual(result.cleanup.errors, ["Couldn't remove t2's lead or worker files: EACCES"]);
});
