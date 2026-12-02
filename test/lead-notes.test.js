import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadNotes } from '../src/lead-notes.js';
import { createLeadTools } from '../src/lead-tools.js';
import { createTaskHub } from '../src/task-hub.js';

/*
 * Telling a lead's session about its workers: when one needs the user,
 * finishes its turn, is stuck, loses its session or is closed, the lead gets
 * one short note typed into its session, as a message from you would be.
 */

const LEAD = 'sy-lead01';
const WORKER = 'sy-wrk001';
const OTHER = 'sy-wrk002';
const memoryFile = (data) => {
  let saved = data;
  return { read: async () => structuredClone(saved), write: async (next) => { saved = next; } };
};
const hubTask = (id, overrides = {}) => ({
  id, title: `Task ${id}`, notes: '', dueOn: null, links: [], createdAt: 1, updatedAt: 1, closedAs: null, closedAt: null, ...overrides,
});
const session = (overrides = {}) => ({ sessionId: 's-w1', status: 'busy', needsYou: false, ...overrides });
const LEAD_SESSION = { sessionId: 's-lead', status: 'idle', needsYou: false };
const worktree = (path, branch, live = []) => ({ path, branch, isMain: false, agents: { live, recent: [] } });
const shop = ({ lead = [LEAD_SESSION], worker = [session()], other = [session({ sessionId: 's-w2' })] } = {}) => [{
  name: 'shop',
  mainPath: '/code/shop',
  worktrees: [
    { path: '/code/shop', branch: 'main', isMain: true },
    worktree('/code/shop-lead', `${LEAD}-build`, lead),
    worktree('/code/shop-tests', `${WORKER}-tests`, worker),
    worktree('/code/shop-docs', `${OTHER}-docs`, other),
  ],
}];

function setup({ repos = shop() } = {}) {
  const taskHub = createTaskHub({ file: memoryFile({ tasks: [
    hubTask(LEAD, { title: 'Build it' }),
    hubTask(WORKER, { parentId: LEAD, title: 'Tests' }),
    hubTask(OTHER, { parentId: LEAD, title: 'Docs' }),
  ] }) });
  const board = { repos };
  const listeners = new Set();
  const watchChanges = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const typed = [];
  const tools = createLeadTools({ taskHub, hubStarter: { start: async () => ({}) }, getRepos: async () => board.repos, watchChanges });
  const notes = createLeadNotes({
    taskHub, leadTools: tools, watchChanges, debounceMs: 0,
    replyToSession: async (body) => { typed.push(body); return { queued: false }; },
  });
  const changed = async () => {
    listeners.forEach((listener) => listener());
    await notes.settled();
  };
  return { notes, tools, lead: tools.forLead(LEAD), board, changed, typed, taskHub };
}

test('a worker that finishes its turn: the lead\'s session is told, naming it', async () => {
  const { notes, board, changed, typed } = setup();
  notes.start();
  await changed();
  assert.deepEqual(typed, [], 'nothing new yet');
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await changed();
  assert.equal(typed.length, 1);
  assert.equal(typed[0].sessionId, 's-lead');
  assert.match(typed[0].text, /sy-wrk001 \(Tests\) finished its turn/);
  // Told once: the same state again says nothing.
  await changed();
  assert.equal(typed.length, 1);
  notes.stop();
});

test('workers that change at once come in one note; one needing the user says so', async () => {
  const { notes, board, changed, typed } = setup();
  notes.start();
  await changed();
  board.repos = shop({ worker: [session({ status: 'idle', needsYou: true })], other: [] });
  await changed();
  assert.equal(typed.length, 1);
  assert.match(typed[0].text, /sy-wrk001 \(Tests\) needs the user/);
  assert.match(typed[0].text, /sy-wrk002 \(Docs\) has no session/);
  notes.stop();
});

test('a closed worker is news; one working again is not', async () => {
  const { notes, board, changed, typed, taskHub } = setup();
  notes.start();
  await changed();
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await changed();
  board.repos = shop({ worker: [session({ status: 'busy' })] });
  await changed();
  assert.equal(typed.length, 1);
  await taskHub.close({ id: OTHER, as: 'done' });
  await changed();
  assert.equal(typed.length, 2);
  assert.match(typed[1].text, /sy-wrk002 \(Docs\) is done/);
  notes.stop();
});

test('when switchyard starts, workers already idle aren\'t news; one already needing the user is', async () => {
  const { notes, changed, typed } = setup({ repos: shop({ worker: [session({ status: 'idle' })], other: [session({ sessionId: 's-w2', needsYou: true })] }) });
  notes.start();
  await changed();
  assert.equal(typed.length, 1);
  assert.doesNotMatch(typed[0].text, /sy-wrk001/);
  assert.match(typed[0].text, /sy-wrk002 \(Docs\) needs the user/);
  notes.stop();
});

test('a lead in wait_for_workers isn\'t typed to: the wait answers it', async () => {
  const { notes, lead, board, changed, typed } = setup();
  notes.start();
  await changed();
  const waiting = lead.waitForWorkers({});
  await new Promise((resolve) => setTimeout(resolve, 5));
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await changed();
  assert.equal((await waiting).changed[0], WORKER);
  assert.deepEqual(typed, []);
  // And what the wait told it isn't typed afterwards either.
  await changed();
  assert.deepEqual(typed, []);
  notes.stop();
});

test('what the lead was told in a note, a later wait doesn\'t answer with again', async () => {
  const { notes, lead, board, changed, typed } = setup();
  notes.start();
  await changed();
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await changed();
  assert.equal(typed.length, 1);
  const result = await lead.waitForWorkers({ timeoutSeconds: 0 });
  assert.equal(result.timedOut, true);
  notes.stop();
});

test('a lead showing a prompt itself is told once it isn\'t; a lead with no session (from outside) never is', async () => {
  const { notes, board, changed, typed } = setup({ repos: shop({ lead: [{ ...LEAD_SESSION, needsYou: true }] }) });
  notes.start();
  await changed();
  board.repos = shop({ lead: [{ ...LEAD_SESSION, needsYou: true }], worker: [session({ status: 'idle' })] });
  await changed();
  assert.deepEqual(typed, []);
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await changed();
  assert.equal(typed.length, 1);
  board.repos = shop({ lead: [], worker: [session({ status: 'idle' })], other: [] });
  await changed();
  assert.equal(typed.length, 1);
  notes.stop();
});

test('a note that fails to type is tried again at the next change', async () => {
  const { notes, board, changed, typed, tools, taskHub } = setup();
  let fail = true;
  const flaky = createLeadNotes({
    taskHub, leadTools: tools, debounceMs: 0, onError: () => {},
    watchChanges: () => () => {},
    replyToSession: async (body) => { if (fail) throw new Error('tmux: gone'); typed.push(body); },
  });
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await flaky.run();
  board.repos = shop();
  await flaky.run();
  board.repos = shop({ worker: [session({ status: 'idle' })] });
  await flaky.run();
  fail = false;
  await flaky.run();
  assert.equal(typed.length, 1);
  notes.stop();
  await changed();
});
