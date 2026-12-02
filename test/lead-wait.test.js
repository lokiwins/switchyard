import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadTools, WAIT } from '../src/lead-tools.js';
import { createTaskHub } from '../src/task-hub.js';

const LEAD = 'sy-lead01';
const WORKER = 'sy-wrk001';
const memoryFile = (data) => {
  let saved = data;
  return { read: async () => structuredClone(saved), write: async (next) => { saved = next; } };
};
const hubTask = (id, overrides = {}) => ({
  id, title: `Task ${id}`, notes: '', dueOn: null, links: [], createdAt: 1, updatedAt: 1, closedAs: null, closedAt: null, ...overrides,
});
const session = (overrides = {}) => ({ sessionId: 's-1', status: 'busy', needsYou: false, ...overrides });
const worktree = (path, branch, live = []) => ({ path, branch, isMain: false, agents: { live, recent: [] } });
/** The shop repo, with the lead's worktree and the worker's, its session as given (none: no session). */
const shop = (workerSessions = [session()]) => [{
  name: 'shop',
  mainPath: '/code/shop',
  worktrees: [
    { path: '/code/shop', branch: 'main', isMain: true },
    worktree('/code/shop-lead', `${LEAD}-build`),
    worktree('/code/shop-tests', `${WORKER}-tests`, workerSessions),
  ],
}];

/** A lead with one working worker; `board.repos` is what switchyard sees now, and `changed()` is a change it's told about. */
function setup() {
  const taskHub = createTaskHub({ file: memoryFile({ tasks: [hubTask(LEAD), hubTask(WORKER, { parentId: LEAD, title: 'Tests' })] }) });
  const board = { repos: shop() };
  const listeners = new Set();
  const watchChanges = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const tools = createLeadTools({ taskHub, hubStarter: { start: async () => ({}) }, getRepos: async () => board.repos, watchChanges });
  const changed = () => listeners.forEach((listener) => listener());
  return { lead: tools.forLead(LEAD), board, changed, listeners, taskHub };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test('wait_for_workers answers when a worker\'s state changes, with the workers as list_workers gives them', async () => {
  const { lead, board, changed } = setup();
  const waiting = lead.waitForWorkers({});
  let answered = false;
  waiting.then(() => { answered = true; });
  await tick();
  // A change that leaves every state as it was doesn't answer.
  changed();
  await tick();
  assert.equal(answered, false);
  board.repos = shop([session({ status: 'idle' })]);
  changed();
  const result = await waiting;
  assert.deepEqual(result.changed, [WORKER]);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.workers.map((w) => [w.id, w.state]), [[WORKER, 'idle']]);
  assert.deepEqual(result.workers, await lead.listWorkers());
});

test('given the states the lead last saw, it answers at once when one has moved since', async () => {
  const { lead } = setup();
  const result = await lead.waitForWorkers({ known: { [WORKER]: 'needs you' } });
  assert.deepEqual(result.changed, [WORKER]);
  assert.equal(result.workers[0].state, 'working');
});

test('given states that still hold, it waits as without them', async () => {
  const { lead, board, changed } = setup();
  const waiting = lead.waitForWorkers({ known: { [WORKER]: 'working' } });
  await tick();
  board.repos = shop([]);
  changed();
  assert.deepEqual((await waiting).workers[0].state, 'no session');
});

test('a subtask closed from the dashboard counts as a change', async () => {
  const { lead, changed, taskHub } = setup();
  const waiting = lead.waitForWorkers({});
  await tick();
  await taskHub.close({ id: WORKER, as: 'done' });
  changed();
  const result = await waiting;
  assert.equal(result.workers[0].state, 'done');
});

test('when the time runs out it says so, with the workers as they are', async () => {
  const { lead, listeners } = setup();
  const result = await lead.waitForWorkers({ timeoutSeconds: 0.05 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.changed, []);
  assert.equal(result.workers[0].state, 'working');
  assert.equal(listeners.size, 0, 'stops listening once answered');
});

test('a worker going stuck wakes it, though nothing else changed', async () => {
  const { lead, board } = setup();
  board.repos = shop([session({ stuckAt: Date.now() + 40 })]);
  const result = await lead.waitForWorkers({ timeoutSeconds: 5 });
  assert.equal(result.timedOut, false);
  assert.equal(result.workers[0].state, 'stuck');
});

test('a cancelled wait stops listening and answers nothing', async () => {
  const { lead, listeners } = setup();
  const controller = new AbortController();
  const waiting = lead.waitForWorkers({}, { signal: controller.signal });
  await tick();
  assert.equal(listeners.size, 1);
  controller.abort();
  await assert.rejects(waiting, /cancelled/);
  assert.equal(listeners.size, 0);
});

test(`a lead can have at most ${WAIT.perLead} waits open at once`, async () => {
  const { lead } = setup();
  const controller = new AbortController();
  const waits = Array.from({ length: WAIT.perLead }, () => lead.waitForWorkers({}, { signal: controller.signal }).catch(() => {}));
  await tick();
  await assert.rejects(lead.waitForWorkers({}), (error) => error.status === 429);
  controller.abort();
  await Promise.all(waits);
  // Ended waits free their places.
  const result = await lead.waitForWorkers({ timeoutSeconds: 0.01 });
  assert.equal(result.timedOut, true);
});

test('the wait is capped, however long the lead asks for', () => {
  assert.ok(WAIT.defaultSeconds < WAIT.maxSeconds);
  assert.equal(WAIT.maxSeconds, 600);
});

test('a lead whose task closes mid-wait gets the refusal, not a hang', async () => {
  const { lead, changed, taskHub } = setup();
  const waiting = lead.waitForWorkers({});
  await tick();
  await taskHub.close({ id: LEAD, as: 'dropped' });
  changed();
  await assert.rejects(waiting, (error) => error.status === 409);
});

test('a worker\'s checks finishing wakes it too, though its state is the same', async () => {
  const taskHub = createTaskHub({ file: memoryFile({ tasks: [hubTask(LEAD), hubTask(WORKER, { parentId: LEAD, title: 'Tests' })] }) });
  let checks = { '/code/shop-tests': [{ name: 'test', state: 'running', outOfDate: false }] };
  const listeners = new Set();
  const tools = createLeadTools({
    taskHub, hubStarter: { start: async () => ({}) }, getRepos: async () => shop(), checkResults: async () => checks,
    watchChanges: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  });
  const waiting = tools.forLead(LEAD).waitForWorkers({ known: { [WORKER]: 'working' } });
  await tick();
  checks = { '/code/shop-tests': [{ name: 'test', state: 'passed', outOfDate: false }] };
  listeners.forEach((listener) => listener());
  const result = await waiting;
  assert.deepEqual(result.changed, [WORKER]);
  assert.equal(result.workers[0].state, 'working');
  assert.deepEqual(result.workers[0].worktrees[0].checks, [{ name: 'test', state: 'passed', outOfDate: false }]);
});

test('a change since the lead last looked answers at once, even without known: switchyard remembers what it told the lead', async () => {
  const { lead, board } = setup();
  assert.equal((await lead.listWorkers())[0].state, 'working');
  board.repos = shop([session({ status: 'idle' })]);
  const result = await lead.waitForWorkers({ timeoutSeconds: 5 });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.changed, [WORKER]);
  // Now the lead has seen idle: the next wait waits.
  const next = await lead.waitForWorkers({ timeoutSeconds: 0.05 });
  assert.equal(next.timedOut, true);
});

test('checks that finish before the lead gets round to waiting still answer the wait at once', async () => {
  const taskHub = createTaskHub({ file: memoryFile({ tasks: [hubTask(LEAD), hubTask(WORKER, { parentId: LEAD, title: 'Tests' })] }) });
  let checks = {};
  const tools = createLeadTools({
    taskHub, hubStarter: { start: async () => ({}) }, getRepos: async () => shop(), checkResults: async () => checks,
    startChecks: async ({ path }) => {
      // A quick check: done before run_checks has even answered.
      checks = { [path]: [{ name: 'test', state: 'passed', outOfDate: false }] };
      return { path, checks: [{ name: 'test', state: 'running' }] };
    },
  });
  const lead = tools.forLead(LEAD);
  await lead.runChecks({ id: WORKER });
  const result = await lead.waitForWorkers({ timeoutSeconds: 5 });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.workers[0].worktrees[0].checks, [{ name: 'test', state: 'passed', outOfDate: false }]);
});
