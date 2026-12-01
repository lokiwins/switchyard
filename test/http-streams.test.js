import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createHandler } from '../src/http/handler.js';
import { ActionError } from '../src/errors.js';

/*
 * The server-sent event streams, over a real socket with stand-in services:
 * what each sends first, what it sends on a change, and that closing the page
 * lets go of what the stream held.
 */

const sessions = { repos: [], liveSessions: [], endedSessions: [] };

/** Services every stream's badges and payloads read, with `overrides` on top. */
function baseServices(overrides = {}) {
  return {
    port: 0,
    capabilities: { tmux: true },
    stateService: { getSessions: async () => sessions },
    prService: { forBadges: async () => ({ authored: [], reviewRequested: [] }) },
    approvals: { reconcile() {}, pending: () => [] },
    taskTools: { cachedTasks: () => [] },
    taskHub: { list: async () => [] },
    taskStarts: { list: () => [] },
    hookInstalled: async () => false,
    ...overrides,
  };
}

async function withServer(services, run) {
  const server = createServer(createHandler(services));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  services.port = port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/**
 * Open a stream; `next()` resolves to its next event ({ event, data } or { retry }),
 * `close()` drops the connection as a page leaving would.
 */
function openStream(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const queue = [];
      const waiting = [];
      let buffer = '';
      const push = (item) => (waiting.length ? waiting.shift()(item) : queue.push(item));
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const fields = Object.fromEntries(block.split('\n').filter((l) => !l.startsWith(':')).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
          if (fields.retry) push({ retry: Number(fields.retry) });
          // Output is base64 text; every other event is JSON.
          else if (fields.event) push({ event: fields.event, data: fields.event === 'output' ? fields.data : JSON.parse(fields.data) });
        }
      });
      res.on('end', () => push({ ended: true }));
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: () => new Promise((done) => { let text = buffer; res.on('data', (c) => { text += c; }); res.on('end', () => done(text)); }),
        next: () => new Promise((done) => (queue.length ? done(queue.shift()) : waiting.push(done))),
        close: () => req.destroy(),
      });
    });
    req.on('error', (error) => (error.code === 'ECONNRESET' ? undefined : reject(error)));
    req.end();
  });
}

/** Resolves once `check()` is true, polling briefly; for effects that follow a closed connection. */
async function eventually(check) {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check());
}

function fakeFeed() {
  const subscribers = new Set();
  let changes = 0;
  return {
    subscribe: (send) => { subscribers.add(send); return () => subscribers.delete(send); },
    changed: () => { changes += 1; },
    publish: (data) => subscribers.forEach((send) => send(data)),
    get subscribers() { return subscribers.size; },
    get changes() { return changes; },
  };
}

test('Agents: the sessions at once, then each update; leaving the page unsubscribes', async () => {
  const agentFeed = fakeFeed();
  await withServer(baseServices({ agentFeed }), async (port) => {
    const stream = await openStream(port, '/api/agents/stream');
    assert.equal(stream.status, 200);
    assert.match(stream.headers['content-type'], /text\/event-stream/);
    const first = await stream.next();
    assert.equal(first.event, 'agents');
    assert.deepEqual(first.data.liveSessions, []);
    assert.ok(first.data.nav, 'with the badges');
    assert.equal(agentFeed.changes, 1, 'a fresh copy is asked for, in case the cached one missed a change');
    agentFeed.publish({ liveSessions: [{ sessionId: 's1' }] });
    assert.deepEqual((await stream.next()).data, { liveSessions: [{ sessionId: 's1' }] });
    assert.equal(agentFeed.subscribers, 1);
    stream.close();
    await eventually(() => agentFeed.subscribers === 0);
  });
});

test('Agents: sessions that cannot be read are a failure event the page can show', async () => {
  const services = baseServices({ agentFeed: fakeFeed(), stateService: { getSessions: async () => { throw new Error('ps failed'); } } });
  await withServer(services, async (port) => {
    const stream = await openStream(port, '/api/agents/stream');
    assert.deepEqual(await stream.next(), { event: 'failure', data: { error: 'ps failed' } });
    stream.close();
  });
});

test('PRs: the page at once with its badges, a copy that only differs in when it was made is skipped, a change is sent', async () => {
  let listener;
  let unsubscribed = false;
  const page = (title, generatedAt) => ({ authored: [{ title }], reviewRequested: [], generatedAt });
  const services = baseServices({
    prService: {
      forBadges: async () => ({ authored: [], reviewRequested: [] }),
      getPrs: async () => page('First', 1),
      subscribe: (send) => { listener = send; return () => { unsubscribed = true; }; },
    },
  });
  await withServer(services, async (port) => {
    const stream = await openStream(port, '/api/prs/stream');
    const first = await stream.next();
    assert.equal(first.event, 'prs');
    assert.equal(first.data.authored[0].title, 'First');
    assert.deepEqual(first.data.capabilities, { tmux: true });
    assert.ok(first.data.nav);
    await listener(page('First', 2));
    await listener(page('Second', 3));
    assert.equal((await stream.next()).data.authored[0].title, 'Second', 'the same page made again was not sent');
    stream.close();
    await eventually(() => unsubscribed);
  });
});

test("Graph: a session's graph now and as it grows; an unknown session is refused with its status", async () => {
  let send;
  let unsubscribed = false;
  const sessionGraphs = {
    subscribe: async (sessionId, onGraph) => {
      if (sessionId !== 'known') throw new ActionError(404, 'No such session');
      send = onGraph;
      onGraph({ nodes: [1] });
      return () => { unsubscribed = true; };
    },
  };
  await withServer(baseServices({ sessionGraphs }), async (port) => {
    const refused = await openStream(port, '/api/agents/graph/stream?session=nope');
    assert.equal(refused.status, 404);
    const stream = await openStream(port, '/api/agents/graph/stream?session=known');
    assert.deepEqual(await stream.next(), { event: 'graph', data: { nodes: [1] } });
    send({ nodes: [1, 2] });
    assert.deepEqual(await stream.next(), { event: 'graph', data: { nodes: [1, 2] } });
    stream.close();
    await eventually(() => unsubscribed);
  });
});

function fakeTerminals() {
  const state = { started: [], closed: 0, events: null };
  return {
    state,
    start: async (args, events) => {
      state.started.push(args);
      state.events = events;
      events.ready({ token: 't1', cols: args.cols, rows: args.rows });
      return () => { state.closed += 1; };
    },
  };
}

test('Live terminal: ready with its token at the size asked, output as base64, a resize, then end closes the stream', async () => {
  const liveTerminals = fakeTerminals();
  await withServer(baseServices({ liveTerminals }), async (port) => {
    const stream = await openStream(port, '/api/terminal/live?sessionId=s1&cols=120&rows=40', { 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(stream.status, 200);
    assert.deepEqual(liveTerminals.state.started, [{ sessionId: 's1', cols: 120, rows: 40 }]);
    assert.deepEqual(await stream.next(), { retry: 2000 }, 'a dropped stream is reopened after this long');
    assert.deepEqual(await stream.next(), { event: 'ready', data: { token: 't1', cols: 120, rows: 40 } });
    liveTerminals.state.events.output(Buffer.from('hello'));
    const output = await stream.next();
    assert.equal(output.event, 'output');
    assert.equal(Buffer.from(output.data, 'base64').toString(), 'hello');
    liveTerminals.state.events.resize({ cols: 100, rows: 30 });
    assert.deepEqual(await stream.next(), { event: 'resize', data: { cols: 100, rows: 30 } });
    liveTerminals.state.events.end();
    assert.deepEqual(await stream.next(), { event: 'end', data: {} });
    assert.deepEqual(await stream.next(), { ended: true });
  });
});

test('Live terminal: another site cannot open one, and leaving the page lets go of the tmux client', async () => {
  const liveTerminals = fakeTerminals();
  await withServer(baseServices({ liveTerminals }), async (port) => {
    const elsewhere = await openStream(port, '/api/terminal/live?sessionId=s1', { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(elsewhere.status, 403);
    assert.equal(liveTerminals.state.started.length, 0, 'no tmux client was attached');
    const stream = await openStream(port, '/api/terminal/live?sessionId=s1', { 'Sec-Fetch-Site': 'same-origin' });
    await stream.next();
    stream.close();
    await eventually(() => liveTerminals.state.closed === 1);
  });
});
