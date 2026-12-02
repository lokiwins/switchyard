import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadTools } from '../src/lead-tools.js';
import { noteFor } from '../src/lead-notes.js';
import { createTaskHub } from '../src/task-hub.js';

/*
 * A lead answering its workers' permission prompts. What Settings › Workers
 * allows never asks; any other permission prompt goes to the lead (and to you
 * on the dashboard, whichever answers first), unless Settings › Workers sends
 * them only to you. A question in a worker's session stays yours.
 */

const LEAD = 'sy-lead01';
const WORKER = 'sy-wrk001';
const memoryFile = (data) => {
  let saved = data;
  return { read: async () => structuredClone(saved), write: async (next) => { saved = next; } };
};
const hubTask = (id, overrides = {}) => ({
  id, title: `Task ${id}`, notes: '', dueOn: null, links: [], createdAt: 1, updatedAt: 1, closedAs: null, closedAt: null, ...overrides,
});
const worktree = (path, branch, live = []) => ({ path, branch, isMain: false, agents: { live, recent: [] } });
const asking = { sessionId: 's-w1', status: 'idle', needsYou: true };

function setup({ promptsTo = 'lead', pending = [{ id: 'a1', sessionId: 's-w1', toolName: 'Bash', summary: 'npm install left-pad' }], tasks } = {}) {
  const taskHub = createTaskHub({ file: memoryFile({ tasks: tasks ?? [
    hubTask(LEAD), hubTask(WORKER, { parentId: LEAD, title: 'Tests' }), hubTask('sy-other1'), hubTask('sy-wrk009', { parentId: 'sy-other1' }),
  ] }) });
  const repos = [{
    name: 'shop', mainPath: '/code/shop', worktrees: [
      { path: '/code/shop', branch: 'main', isMain: true },
      worktree('/code/shop-lead', `${LEAD}-build`),
      worktree('/code/shop-tests', `${WORKER}-tests`, [asking]),
      worktree('/code/shop-other', 'sy-wrk009-x', [{ ...asking, sessionId: 's-w9' }]),
    ],
  }];
  const decided = [];
  const approvals = {
    pending: () => pending,
    decide: (body) => { decided.push(body); return { behavior: body.behavior }; },
  };
  const tools = createLeadTools({
    taskHub, hubStarter: { start: async () => ({}) }, getRepos: async () => repos, approvals, promptsTo: () => promptsTo,
  });
  return { lead: tools.forLead(LEAD), tools, decided };
}

test('a worker\'s permission prompt shows in list_workers and worker_status: the tool and what it would do', async () => {
  const { lead } = setup();
  const [worker] = await lead.listWorkers();
  assert.equal(worker.state, 'needs you');
  assert.deepEqual(worker.asks, { tool: 'Bash', summary: 'npm install left-pad', leadMayAnswer: true });
  const status = await lead.workerStatus({ id: WORKER });
  assert.deepEqual(status.asks, worker.asks);
  // Sent only to the user: still shown, so the lead knows what its worker waits on.
  const [onlyYou] = await setup({ promptsTo: 'you' }).lead.listWorkers();
  assert.equal(onlyYou.asks.leadMayAnswer, false);
  // A question, not a permission prompt: no asks.
  const [question] = await setup({ pending: [] }).lead.listWorkers();
  assert.equal(question.asks, null);
});

test('answer_worker allows or denies the worker\'s permission prompt, with the lead\'s reason', async () => {
  const { lead, decided } = setup();
  assert.deepEqual(await lead.answerWorker({ id: WORKER, allow: true }), { id: WORKER, tool: 'Bash', summary: 'npm install left-pad', answered: 'allow' });
  await lead.answerWorker({ id: WORKER, allow: false, reason: 'Use the lockfile; no new packages.' });
  assert.deepEqual(decided, [
    { id: 'a1', behavior: 'allow' },
    { id: 'a1', behavior: 'deny', message: 'Use the lockfile; no new packages.' },
  ]);
});

test('answer_worker is refused when Settings › Workers sends workers\' prompts only to the user', async () => {
  const { lead, decided } = setup({ promptsTo: 'you' });
  await assert.rejects(lead.answerWorker({ id: WORKER, allow: true }), (error) => error.status === 403 && /Settings › Workers/.test(error.message));
  assert.deepEqual(decided, []);
});

test('answer_worker is refused with no permission prompt to answer (a question is the user\'s), or for another lead\'s worker', async () => {
  const none = setup({ pending: [] });
  await assert.rejects(none.lead.answerWorker({ id: WORKER, allow: true }), (error) => error.status === 409 && /user/.test(error.message));
  const { lead, decided } = setup({ pending: [{ id: 'a9', sessionId: 's-w9', toolName: 'Bash', summary: 'rm -rf build' }] });
  await assert.rejects(lead.answerWorker({ id: 'sy-wrk009', allow: true }), (error) => error.status === 404);
  // Its own worker isn't asking, and another worker's prompt isn't its to answer.
  await assert.rejects(lead.answerWorker({ id: WORKER, allow: true }), (error) => error.status === 409);
  assert.deepEqual(decided, []);
});

test('a note says what the worker asks, and whether the lead may answer it', () => {
  const worker = { id: WORKER, title: 'Tests', state: 'needs you' };
  assert.match(noteFor([{ ...worker, asks: { tool: 'Bash', summary: 'npm test', leadMayAnswer: true } }]),
    /sy-wrk001 \(Tests\) asks to use Bash: npm test; answer it with answer_worker \(or the user may\)\./);
  assert.match(noteFor([{ ...worker, asks: { tool: 'Bash', summary: 'npm test', leadMayAnswer: false } }]),
    /sy-wrk001 \(Tests\) asks the user to use Bash: npm test \(Settings › Workers leaves it to them\)\./);
  assert.match(noteFor([{ ...worker, asks: null }]), /sy-wrk001 \(Tests\) needs the user/);
});

test('a prompt that reaches switchyard after its worker turned "needs you" gets its own note', async () => {
  const { createLeadNotes } = await import('../src/lead-notes.js');
  const pending = [];
  const { tools } = setup({ pending });
  const typed = [];
  const leadTools = {
    ...tools,
    // The lead's own session, idle, so notes are typed to it.
    peek: async (id) => ({ ...await tools.peek(id), session: { sessionId: 's-lead', needsYou: false } }),
  };
  const notes = createLeadNotes({
    taskHub: { list: async () => [hubTask(LEAD), hubTask(WORKER, { parentId: LEAD, title: 'Tests' })] },
    leadTools, watchChanges: () => () => {}, debounceMs: 0,
    replyToSession: async (body) => { typed.push(body.text); },
  });
  await notes.run();
  assert.equal(typed.length, 1);
  assert.match(typed[0], /needs the user/);
  pending.push({ id: 'a1', sessionId: 's-w1', toolName: 'Bash', summary: 'npm test' });
  await notes.run();
  assert.equal(typed.length, 2);
  assert.match(typed[1], /asks to use Bash: npm test; answer it with answer_worker/);
  await notes.run();
  assert.equal(typed.length, 2);
});
