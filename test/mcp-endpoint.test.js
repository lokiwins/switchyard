import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { ActionError } from '../src/errors.js';
import { createMcpEndpoint } from '../src/mcp-endpoint.js';

const TOKEN = 'sy-lead01.good';
const calls = [];
let waitAborted = false;
// A wait for this long is held until the client goes away.
const HELD = 599;
const endpoint = createMcpEndpoint({
  leadFrom: async (header) => (header === `Bearer ${TOKEN}` ? 'sy-lead01' : null),
  toolsFor: (lead) => ({
    startWorker: async (args) => {
      calls.push({ lead, args });
      if (args.title === 'fail') throw new ActionError(409, 'The worktree is there already');
      return { id: 'sy-wrk001', title: args.title };
    },
    listWorkers: async () => [{ id: 'sy-wrk001', state: 'working', lead }],
    workerStatus: async (args) => { calls.push({ lead, status: args }); return { id: args.id, state: 'idle' }; },
    messageWorker: async (args) => { calls.push({ lead, message: args }); return { sent: true }; },
    endWorker: async (args) => { calls.push({ lead, end: args }); return { ended: ['abc'] }; },
    answerWorker: async (args) => { calls.push({ lead, answer: args }); return { answered: args.allow ? 'allow' : 'deny' }; },
    mergeWorker: async (args) => { calls.push({ lead, merge: args }); return { merged: true }; },
    runChecks: async (args) => { calls.push({ lead, checks: args }); return { started: [] }; },
    waitForWorkers: (args, { signal }) => {
      calls.push({ lead, wait: args });
      if (args.timeoutSeconds !== HELD) return Promise.resolve({ workers: [], changed: [], timedOut: true });
      // Held until the client goes away.
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { waitAborted = true; reject(new Error('cancelled')); });
      });
    },
  }),
});

let server;
let url;
before(async () => {
  server = createServer((req, res) => endpoint.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
});
after(() => server.close());

const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` };
let nextId = 0;
async function rpc(method, params = {}, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { ...HEADERS, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: nextId += 1, method, params }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const toolText = (body) => JSON.parse(body.result.content[0].text);

test('it answers MCP: initialize, then the lead\'s tools', async () => {
  const init = await rpc('initialize', INIT);
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'switchyard');
  const { body } = await rpc('tools/list');
  assert.deepEqual(body.result.tools.map((t) => t.name).sort(), ['answer_worker', 'end_worker', 'list_workers', 'merge_worker', 'message_worker', 'run_checks', 'start_worker', 'wait_for_workers', 'worker_status']);
  for (const name of ['worker_status', 'message_worker', 'end_worker', 'merge_worker', 'run_checks', 'answer_worker']) {
    assert.ok(body.result.tools.find((t) => t.name === name).inputSchema.required.includes('id'), name);
  }
  assert.match(body.result.tools.find((t) => t.name === 'list_workers').description, /idle, needs you, stuck/);
  const start = body.result.tools.find((t) => t.name === 'start_worker');
  assert.deepEqual(start.inputSchema.required, ['title']);
});

test('the tools that only look are marked read-only; the ones that start, message or end a worker are not', async () => {
  const { body } = await rpc('tools/list');
  const readOnly = body.result.tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
  assert.deepEqual(readOnly, ['list_workers', 'wait_for_workers', 'worker_status']);
});

test('the tools act for the lead the token names', async () => {
  const listed = await rpc('tools/call', { name: 'list_workers', arguments: {} });
  assert.deepEqual(toolText(listed.body), [{ id: 'sy-wrk001', state: 'working', lead: 'sy-lead01' }]);
  const started = await rpc('tools/call', { name: 'start_worker', arguments: { title: 'Write the tests', notes: 'Only totals' } });
  assert.deepEqual(toolText(started.body), { id: 'sy-wrk001', title: 'Write the tests' });
  assert.deepEqual(calls.at(-1), { lead: 'sy-lead01', args: { title: 'Write the tests', notes: 'Only totals' } });
});

test('a refusal comes back as the tool\'s error, in words, for the lead to read', async () => {
  const { body } = await rpc('tools/call', { name: 'start_worker', arguments: { title: 'fail' } });
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /worktree is there already/);
});

test('bad arguments are refused before the tool runs', async () => {
  const before = calls.length;
  const { body } = await rpc('tools/call', { name: 'start_worker', arguments: { title: '' } });
  assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  assert.equal(calls.length, before);
});

test('without the lead\'s token, nothing', async () => {
  for (const auth of [undefined, 'Bearer wrong']) {
    const headers = { ...HEADERS };
    if (auth) headers.Authorization = auth; else delete headers.Authorization;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(res.status, 401, String(auth));
  }
});

test('a browser (anything sending Origin) is refused, even with the token', async () => {
  const { status } = await rpc('tools/list', {}, { Origin: 'http://127.0.0.1:4477' });
  assert.equal(status, 403);
});

test('only POST: there is no stream to open', async () => {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'text/event-stream' } });
  assert.equal(res.status, 405);
});

test('an oversized body is refused', async () => {
  const res = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(2_000_000) } }) });
  assert.equal(res.status, 413);
});

test('worker_status, message_worker and end_worker pass the worker\'s id (and the message) to the lead\'s tools', async () => {
  assert.deepEqual(toolText((await rpc('tools/call', { name: 'worker_status', arguments: { id: 'sy-wrk001' } })).body), { id: 'sy-wrk001', state: 'idle' });
  await rpc('tools/call', { name: 'message_worker', arguments: { id: 'sy-wrk001', text: 'Round half up.' } });
  await rpc('tools/call', { name: 'end_worker', arguments: { id: 'sy-wrk001' } });
  assert.deepEqual(calls.slice(-3), [
    { lead: 'sy-lead01', status: { id: 'sy-wrk001' } },
    { lead: 'sy-lead01', message: { id: 'sy-wrk001', text: 'Round half up.' } },
    { lead: 'sy-lead01', end: { id: 'sy-wrk001' } },
  ]);
});

test('answer_worker passes the worker\'s id, the answer and the reason to the lead\'s tools', async () => {
  await rpc('tools/call', { name: 'answer_worker', arguments: { id: 'sy-wrk001', allow: false, reason: 'No new packages.' } });
  assert.deepEqual(calls.at(-1), { lead: 'sy-lead01', answer: { id: 'sy-wrk001', allow: false, reason: 'No new packages.' } });
  const { body } = await rpc('tools/list');
  const spec = body.result.tools.find((t) => t.name === 'answer_worker');
  assert.deepEqual(spec.inputSchema.required.sort(), ['allow', 'id']);
});

test('a worker id that isn\'t one is refused before the tool runs', async () => {
  const before = calls.length;
  const { body } = await rpc('tools/call', { name: 'end_worker', arguments: { id: '../x' } });
  assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  assert.equal(calls.length, before);
});

test('wait_for_workers passes the states the lead knows and how long to wait', async () => {
  const known = { 'sy-wrk001': 'working' };
  const { body } = await rpc('tools/call', { name: 'wait_for_workers', arguments: { known, timeoutSeconds: 30 } });
  assert.deepEqual(toolText(body), { workers: [], changed: [], timedOut: true });
  assert.deepEqual(calls.at(-1), { lead: 'sy-lead01', wait: { known, timeoutSeconds: 30 } });
});

test('wait_for_workers refuses a wait longer than the cap, or a state for something that isn\'t a worker id', async () => {
  const before = calls.length;
  for (const args of [{ timeoutSeconds: 601 }, { timeoutSeconds: 0 }, { known: { nope: 'working' } }]) {
    const { body } = await rpc('tools/call', { name: 'wait_for_workers', arguments: args });
    assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  }
  assert.equal(calls.length, before);
});

test('a client that goes away mid-wait ends the wait', async () => {
  const controller = new AbortController();
  const call = fetch(url, {
    method: 'POST', headers: HEADERS, signal: controller.signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: 'wait_for_workers', arguments: { timeoutSeconds: HELD } } }),
  }).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await call;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(waitAborted, true);
});

test('merge_worker and run_checks pass the worker\'s id, and the repo or check named', async () => {
  await rpc('tools/call', { name: 'merge_worker', arguments: { id: 'sy-wrk001', repo: 'web' } });
  assert.deepEqual(calls.at(-1), { lead: 'sy-lead01', merge: { id: 'sy-wrk001', repo: 'web' } });
  await rpc('tools/call', { name: 'run_checks', arguments: { id: 'sy-wrk001', name: 'lint' } });
  assert.deepEqual(calls.at(-1), { lead: 'sy-lead01', checks: { id: 'sy-wrk001', name: 'lint' } });
});
