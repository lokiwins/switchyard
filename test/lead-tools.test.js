import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadTools, MAX_OPEN_WORKERS, workerState } from '../src/lead-tools.js';
import { createTaskHub } from '../src/task-hub.js';

const LEAD = 'sy-lead01';
const memoryFile = (data) => {
  let saved = data;
  return { read: async () => structuredClone(saved), write: async (next) => { saved = next; } };
};
const hubTask = (id, overrides = {}) => ({
  id, title: `Task ${id}`, notes: '', dueOn: null, links: [], createdAt: 1, updatedAt: 1, closedAs: null, closedAt: null, ...overrides,
});
const session = (overrides = {}) => ({ sessionId: 's-1', status: 'busy', needsYou: false, ...overrides });
const worktree = (path, branch, live = []) => ({ path, branch, isMain: false, agents: { live, recent: [] } });
const repo = (name, worktrees = []) => ({ name, mainPath: `/code/${name}`, worktrees: [{ path: `/code/${name}`, branch: 'main', isMain: true }, ...worktrees] });

function setup({
  tasks = [hubTask(LEAD)], repos = [repo('shop', [worktree('/code/shop-lead', `${LEAD}-build-it`)]), repo('web')], failStart = false, checks = {},
} = {}) {
  let ids = 0;
  const taskHub = createTaskHub({ file: memoryFile({ tasks }), newId: () => `sy-wrk${String(ids += 1).padStart(3, '0')}` });
  const starts = [];
  const startOptions = [];
  const hubStarter = {
    start: async (body, options) => {
      starts.push(body);
      startOptions.push(options);
      if (failStart) throw Object.assign(new Error('The worktree is there already'), { status: 409 });
      return { path: `/code/shop-${body.id}`, branch: `${body.id}-work`, window: 'shop-w' };
    },
  };
  const acted = [];
  const actions = {
    replyToSession: async (body) => { acted.push(['reply', body]); return { queued: false }; },
    endSession: async (body) => { acted.push(['end', body]); return { ended: true }; },
  };
  const reports = [];
  const gitReport = async (args) => { reports.push(args); return { base: args.base, commits: [], changes: null, uncommitted: [] }; };
  const reviewStatus = async (review, live) => ({ ...review, live: live.some((s) => s.sessionId === review.sessionId), state: 'reviewing', summary: null });
  const merges = [];
  const mergeBranch = async (args) => { merges.push(args); return { merged: true, commit: 'abc1234', changes: { files: 1, insertions: 2, deletions: 0 } }; };
  const checkStarts = [];
  const startChecks = async (body) => { checkStarts.push(body); return { path: body.path, repoName: 'shop', checks: [{ name: body.name ?? 'test', state: 'running' }] }; };
  const tools = createLeadTools({
    taskHub, hubStarter, getRepos: async () => repos, actions, checkResults: async () => checks, gitReport, reviewStatus, mergeBranch, startChecks,
  });
  return { tools, taskHub, starts, startOptions, acted, reports, merges, checkStarts };
}

test('start_worker adds a subtask under the lead\'s task and starts it in the lead\'s repo', async () => {
  const { tools, taskHub, starts } = setup();
  const result = await tools.forLead(LEAD).startWorker({ title: 'Write the totals tests', notes: 'Only the totals.' });
  const made = (await taskHub.list()).find((t) => t.title === 'Write the totals tests');
  assert.equal(made.parentId, LEAD);
  assert.equal(made.notes, 'Only the totals.');
  // In the lead's repo: hub-start then begins it from the lead's branch there.
  assert.deepEqual(starts, [{ id: made.id, repo: '/code/shop' }]);
  assert.deepEqual(result, { id: made.id, title: 'Write the totals tests', repo: 'shop', branch: `${made.id}-work`, path: `/code/shop-${made.id}` });
});

test('start_worker can name another repo, by name', async () => {
  const { tools, starts } = setup();
  await tools.forLead(LEAD).startWorker({ title: 'Show the totals', repo: 'web' });
  assert.equal(starts[0].repo, '/code/web');
  await assert.rejects(tools.forLead(LEAD).startWorker({ title: 'X', repo: 'nope' }), (error) => error.status === 404 && /shop, web/.test(error.message));
});

test('start_worker needs a repo when the lead has no worktree to take it from', async () => {
  const { tools } = setup({ repos: [repo('shop'), repo('web')] });
  await assert.rejects(tools.forLead(LEAD).startWorker({ title: 'X' }), (error) => error.status === 400 && /repo/.test(error.message));
});

test('a worker that fails to start leaves no subtask behind, so a retry doesn\'t make two', async () => {
  const { tools, taskHub } = setup({ failStart: true });
  await assert.rejects(tools.forLead(LEAD).startWorker({ title: 'Write the tests' }), (error) => error.status === 409);
  assert.deepEqual((await taskHub.list()).map((t) => t.id), [LEAD]);
});

test('only an open, top-level task leads', async () => {
  const { tools } = setup({ tasks: [hubTask(LEAD, { closedAs: 'done' }), hubTask('sy-sub001', { parentId: 'sy-other' }), hubTask('sy-other')] });
  await assert.rejects(tools.forLead(LEAD).startWorker({ title: 'X' }), (error) => error.status === 409 && /done/.test(error.message));
  await assert.rejects(tools.forLead('sy-sub001').listWorkers(), (error) => error.status === 403);
  await assert.rejects(tools.forLead('sy-gone00').listWorkers(), (error) => error.status === 404);
});

test(`a lead has at most ${MAX_OPEN_WORKERS} open workers at once`, async () => {
  const workers = Array.from({ length: MAX_OPEN_WORKERS }, (_, i) => hubTask(`sy-open0${i}`, { parentId: LEAD }));
  const { tools, starts } = setup({ tasks: [hubTask(LEAD), ...workers, hubTask('sy-done00', { parentId: LEAD, closedAs: 'done' })] });
  await assert.rejects(tools.forLead(LEAD).startWorker({ title: 'One more' }), (error) => error.status === 409 && /at most/.test(error.message));
  assert.equal(starts.length, 0);
});

test('list_workers gives each of the lead\'s subtasks, with its worktree and what its session is doing', async () => {
  const tasks = [
    hubTask(LEAD),
    hubTask('sy-wrk001', { parentId: LEAD, title: 'Tests' }),
    hubTask('sy-wrk002', { parentId: LEAD, title: 'Docs', closedAs: 'done' }),
    hubTask('sy-else01', { parentId: 'sy-else00' }),
  ];
  const repos = [repo('shop', [
    worktree('/code/shop-lead', `${LEAD}-build`),
    worktree('/code/shop-tests', 'sy-wrk001-tests', [session({ sessionId: 'abc', status: 'idle', needsYou: true })]),
  ])];
  const { tools } = setup({ tasks, repos });
  assert.deepEqual(await tools.forLead(LEAD).listWorkers(), [
    {
      id: 'sy-wrk001', title: 'Tests', state: 'needs you', closedAs: null, asks: null,
      worktrees: [{
        repo: 'shop', branch: 'sy-wrk001-tests', path: '/code/shop-tests', checks: [],
        sessions: [{ sessionId: 'abc', status: 'idle', needsYou: true, stuck: false, contextHigh: false }],
      }],
    },
    { id: 'sy-wrk002', title: 'Docs', state: 'done', closedAs: 'done', asks: null, worktrees: [] },
  ]);
});

test('a worker\'s state, in a word or two', () => {
  const wt = (live) => [{ live }];
  assert.equal(workerState({ closedAs: 'dropped' }, []), 'dropped');
  assert.equal(workerState({ closedAs: null }, []), 'not started');
  assert.equal(workerState({ closedAs: null }, wt([])), 'no session');
  assert.equal(workerState({ closedAs: null }, wt([session()])), 'working');
  assert.equal(workerState({ closedAs: null }, wt([session({ status: 'idle' })])), 'idle');
  // Waiting on you beats busy elsewhere: the lead should say so, not wait.
  assert.equal(workerState({ closedAs: null }, [{ live: [session()] }, { live: [session({ status: 'idle', needsYou: true })] }]), 'needs you');
});

test('starts asked for at once still keep to the limit: they run one after another', async () => {
  const workers = Array.from({ length: MAX_OPEN_WORKERS - 1 }, (_, i) => hubTask(`sy-open0${i}`, { parentId: LEAD }));
  const { tools, starts } = setup({ tasks: [hubTask(LEAD), ...workers] });
  const lead = tools.forLead(LEAD);
  const results = await Promise.allSettled([lead.startWorker({ title: 'A' }), lead.startWorker({ title: 'B' })]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(starts.length, 1);
});

// A lead with a worker running in its repo, and a worker of another lead.
function withWorkers({ live = [session({ sessionId: 'abc', status: 'idle', lastReply: null })], checks = {} } = {}) {
  const tasks = [hubTask(LEAD), hubTask('sy-wrk001', { parentId: LEAD, title: 'Tests' }), hubTask('sy-other', { parentId: 'sy-else00' }), hubTask('sy-else00')];
  const repos = [repo('shop', [
    worktree('/code/shop-lead', `${LEAD}-build`),
    worktree('/code/shop-tests', 'sy-wrk001-tests', live),
    worktree('/code/shop-other', 'sy-other-x', [session({ sessionId: 'zzz' })]),
  ])];
  return setup({ tasks, repos, checks });
}

test('worker_status: its state, sessions with their last reply, and its work next to the lead\'s branch', async () => {
  const live = [session({ sessionId: 'abc', status: 'idle', transcript: { lastReply: 'Tests written; 2 fail on rounding.', activity: null } })];
  const { tools, reports } = withWorkers({ live, checks: { '/code/shop-tests': [{ name: 'test', state: 'failed', outOfDate: false, finishedAt: 5, trigger: 'manual', output: 'long…' }] } });
  const status = await tools.forLead(LEAD).workerStatus({ id: 'sy-wrk001' });
  assert.deepEqual(reports, [{ path: '/code/shop-tests', base: `${LEAD}-build` }]);
  assert.deepEqual(status, {
    id: 'sy-wrk001', title: 'Tests', state: 'idle', closedAs: null, asks: null,
    worktrees: [{
      repo: 'shop', branch: 'sy-wrk001-tests', path: '/code/shop-tests',
      sessions: [{ sessionId: 'abc', status: 'idle', needsYou: false, stuck: false, contextHigh: false, lastReply: 'Tests written; 2 fail on rounding.', activity: null }],
      work: { base: `${LEAD}-build`, commits: [], changes: null, uncommitted: [] },
      checks: [{ name: 'test', state: 'failed', outOfDate: false }],
      review: null,
    }],
  });
});

test('worker_status in a repo the lead has no branch in compares with nothing, saying so', async () => {
  const tasks = [hubTask(LEAD), hubTask('sy-wrk001', { parentId: LEAD })];
  const repos = [repo('shop', [worktree('/code/shop-lead', `${LEAD}-build`)]), repo('web', [worktree('/code/web-w', 'sy-wrk001-x')])];
  const { tools, reports } = setup({ tasks, repos });
  await tools.forLead(LEAD).workerStatus({ id: 'sy-wrk001' });
  assert.deepEqual(reports, [{ path: '/code/web-w', base: null }]);
});

test('a lead can only see and act on its own workers', async () => {
  const { tools, acted } = withWorkers();
  const lead = tools.forLead(LEAD);
  for (const call of [() => lead.workerStatus({ id: 'sy-other' }), () => lead.messageWorker({ id: 'sy-other', text: 'hi' }), () => lead.endWorker({ id: 'sy-other' }), () => lead.workerStatus({ id: LEAD })]) {
    await assert.rejects(call(), (error) => error.status === 404 && /not one of your workers/.test(error.message));
  }
  assert.deepEqual(acted, []);
});

test('message_worker replies into the worker\'s running session, as Reply on the dashboard does', async () => {
  const { tools, acted } = withWorkers();
  const result = await tools.forLead(LEAD).messageWorker({ id: 'sy-wrk001', text: 'Round half up, then rerun.' });
  assert.deepEqual(acted, [['reply', { sessionId: 'abc', text: 'Round half up, then rerun.' }]]);
  assert.deepEqual(result, { sent: true, sessionId: 'abc', queued: false });
});

test('message_worker won\'t type over a prompt: that one is yours to answer', async () => {
  const { tools, acted } = withWorkers({ live: [session({ sessionId: 'abc', status: 'idle', needsYou: true })] });
  await assert.rejects(tools.forLead(LEAD).messageWorker({ id: 'sy-wrk001', text: 'Go on' }), (error) => error.status === 409 && /user/.test(error.message));
  assert.deepEqual(acted, []);
});

test('message_worker and end_worker need a running session', async () => {
  const { tools } = withWorkers({ live: [] });
  await assert.rejects(tools.forLead(LEAD).messageWorker({ id: 'sy-wrk001', text: 'Go' }), (error) => error.status === 409 && /no running session/.test(error.message));
  await assert.rejects(tools.forLead(LEAD).endWorker({ id: 'sy-wrk001' }), (error) => error.status === 409 && /no running session/.test(error.message));
});

test('end_worker ends its sessions and keeps its worktree, branch and subtask, so its work can still be merged', async () => {
  const { tools, acted, taskHub } = withWorkers({ live: [session({ sessionId: 'abc' }), session({ sessionId: 'def' })] });
  const result = await tools.forLead(LEAD).endWorker({ id: 'sy-wrk001' });
  assert.deepEqual(acted, [['end', { sessionId: 'abc' }], ['end', { sessionId: 'def' }]]);
  assert.deepEqual(result, { ended: ['abc', 'def'], kept: ['/code/shop-tests'] });
  assert.equal((await taskHub.list()).find((t) => t.id === 'sy-wrk001').closedAs, null);
});

test('a worker is started as a worker, so it gets the Workers settings', async () => {
  const { tools, startOptions } = setup();
  await tools.forLead(LEAD).startWorker({ title: 'Write the tests' });
  assert.deepEqual(startOptions, [{ worker: true }]);
});

test('a reviewer\'s session isn\'t the worker\'s: the lead neither counts it, messages it, nor ends it, and sees the review', async () => {
  const REVIEWER = '0b6f1c2e-4a8d-4c1e-9f3a-2d5e6f7a8b9c';
  const tasks = [hubTask(LEAD), hubTask('sy-wrk001', { parentId: LEAD, title: 'Tests', reviews: [{ path: '/code/shop-tests', sessionId: REVIEWER, startedAt: 1 }] })];
  const repos = [repo('shop', [
    worktree('/code/shop-lead', `${LEAD}-build`),
    worktree('/code/shop-tests', 'sy-wrk001-tests', [session({ sessionId: 'abc', status: 'idle' }), session({ sessionId: REVIEWER, status: 'busy' })]),
  ])];
  const { tools, acted } = setup({ tasks, repos });
  const lead = tools.forLead(LEAD);
  const [listed] = await lead.listWorkers();
  assert.equal(listed.state, 'idle', 'the busy reviewer doesn\'t make the worker look busy');
  assert.deepEqual(listed.worktrees[0].sessions.map((s) => s.sessionId), ['abc']);
  const status = await lead.workerStatus({ id: 'sy-wrk001' });
  assert.deepEqual(status.worktrees[0].sessions.map((s) => s.sessionId), ['abc']);
  assert.deepEqual(status.worktrees[0].review, { state: 'reviewing', summary: null, startedAt: 1 });
  await lead.messageWorker({ id: 'sy-wrk001', text: 'Go on' });
  await lead.endWorker({ id: 'sy-wrk001' });
  assert.deepEqual(acted, [['reply', { sessionId: 'abc', text: 'Go on' }], ['end', { sessionId: 'abc' }]]);
});

test('a worker whose session counts as stuck says so, for the lead to nudge or end it', async () => {
  const tasks = [hubTask(LEAD), hubTask('sy-wrk001', { parentId: LEAD })];
  const repos = [repo('shop', [worktree('/code/shop-lead', `${LEAD}-build`),
    worktree('/code/shop-tests', 'sy-wrk001-tests', [session({ sessionId: 'abc', status: 'busy', stuckAt: 1, contextHigh: true })])])];
  const { tools } = setup({ tasks, repos });
  const [listed] = await tools.forLead(LEAD).listWorkers();
  assert.equal(listed.state, 'stuck');
  assert.deepEqual(listed.worktrees[0].sessions, [{ sessionId: 'abc', status: 'busy', needsYou: false, stuck: true, contextHigh: true }]);
});

const workerTasks = [hubTask(LEAD), hubTask('sy-wrk001', { parentId: LEAD, title: 'Docs' })];
const workerRepos = (leadWorktree = true) => [repo('shop', [
  ...(leadWorktree ? [worktree('/code/shop-lead', `${LEAD}-build`)] : []),
  worktree('/code/shop-docs', 'sy-wrk001-docs'),
])];

test('merge_worker merges the worker\'s branch into the lead\'s, in the lead\'s worktree in that repo', async () => {
  const { tools, merges } = setup({ tasks: workerTasks, repos: workerRepos() });
  const result = await tools.forLead(LEAD).mergeWorker({ id: 'sy-wrk001' });
  assert.deepEqual(merges, [{ leadPath: '/code/shop-lead', workerPath: '/code/shop-docs', workerBranch: 'sy-wrk001-docs', message: 'Merge sy-wrk001: Docs' }]);
  assert.deepEqual(result, {
    id: 'sy-wrk001', repo: 'shop', from: 'sy-wrk001-docs', into: `${LEAD}-build`, merged: true, commit: 'abc1234', changes: { files: 1, insertions: 2, deletions: 0 },
  });
});

test('merge_worker needs a branch of the lead\'s to merge into, and a worktree of the worker\'s to merge from', async () => {
  const noLead = setup({ tasks: workerTasks, repos: workerRepos(false) });
  await assert.rejects(noLead.tools.forLead(LEAD).mergeWorker({ id: 'sy-wrk001' }), (error) => error.status === 409 && /no worktree in shop/.test(error.message));
  const notStarted = setup({ tasks: workerTasks, repos: [repo('shop', [worktree('/code/shop-lead', `${LEAD}-build`)])] });
  await assert.rejects(notStarted.tools.forLead(LEAD).mergeWorker({ id: 'sy-wrk001' }), (error) => error.status === 409 && /no worktree yet/.test(error.message));
  assert.deepEqual([...noLead.merges, ...notStarted.merges], []);
});

test('merge_worker only merges the lead\'s own workers', async () => {
  const { tools, merges } = setup({ tasks: [...workerTasks, hubTask('sy-else01', { parentId: 'sy-else00' }), hubTask('sy-else00')], repos: workerRepos() });
  await assert.rejects(tools.forLead(LEAD).mergeWorker({ id: 'sy-else01' }), (error) => error.status === 404);
  assert.deepEqual(merges, []);
});

test('a worker in two repos: merge_worker asks which, and merges the one named', async () => {
  const repos = [
    repo('shop', [worktree('/code/shop-lead', `${LEAD}-build`), worktree('/code/shop-docs', 'sy-wrk001-docs')]),
    repo('web', [worktree('/code/web-lead', `${LEAD}-build`), worktree('/code/web-docs', 'sy-wrk001-docs')]),
  ];
  const { tools, merges } = setup({ tasks: workerTasks, repos });
  await assert.rejects(tools.forLead(LEAD).mergeWorker({ id: 'sy-wrk001' }), (error) => error.status === 400 && /shop, web/.test(error.message));
  await tools.forLead(LEAD).mergeWorker({ id: 'sy-wrk001', repo: 'web' });
  assert.equal(merges[0].leadPath, '/code/web-lead');
});

test('merges for one lead run one after another, so two can\'t touch its worktree at once', async () => {
  const { tools } = setup({ tasks: workerTasks, repos: workerRepos() });
  let running = 0;
  let most = 0;
  const lead = createLeadTools({
    taskHub: createTaskHub({ file: memoryFile({ tasks: workerTasks }) }), hubStarter: { start: async () => ({}) }, getRepos: async () => workerRepos(),
    mergeBranch: async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      return { merged: true, commit: 'x', changes: null };
    },
  }).forLead(LEAD);
  await Promise.all([lead.mergeWorker({ id: 'sy-wrk001' }), lead.mergeWorker({ id: 'sy-wrk001' })]);
  assert.equal(most, 1);
  assert.ok(tools);
});

test('run_checks starts the repo\'s checks in the worker\'s worktree: one by name, or all', async () => {
  const { tools, checkStarts } = setup({ tasks: workerTasks, repos: workerRepos() });
  const result = await tools.forLead(LEAD).runChecks({ id: 'sy-wrk001', name: 'lint' });
  await tools.forLead(LEAD).runChecks({ id: 'sy-wrk001' });
  assert.deepEqual(checkStarts, [{ path: '/code/shop-docs', name: 'lint' }, { path: '/code/shop-docs' }]);
  assert.deepEqual(result, { id: 'sy-wrk001', repo: 'shop', path: '/code/shop-docs', started: [{ name: 'lint', state: 'running' }] });
});

test('list_workers shows each worktree\'s check results, for a lead deciding whether to merge', async () => {
  const checks = { '/code/shop-docs': [{ name: 'test', state: 'failed', outOfDate: false, output: 'long output' }] };
  const { tools } = setup({ tasks: workerTasks, repos: workerRepos(), checks });
  const [worker] = await tools.forLead(LEAD).listWorkers();
  assert.deepEqual(worker.worktrees[0].checks, [{ name: 'test', state: 'failed', outOfDate: false }]);
});
