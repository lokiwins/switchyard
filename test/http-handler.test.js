import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createHandler } from '../src/http/handler.js';
import { ActionError } from '../src/errors.js';

/*
 * The HTTP layer with stand-in services: every service method records its call
 * and answers { called: 'service.method' }, unless a test gives it another.
 */
function fakeServices(overrides = {}) {
  const calls = [];
  const service = (name) => new Proxy({}, {
    get: (_, method) => (method === 'then' ? undefined : (...args) => {
      calls.push({ call: `${name}.${String(method)}`, args });
      return overrides[`${name}.${String(method)}`]?.(...args) ?? { called: `${name}.${String(method)}` };
    }),
  });
  const services = new Proxy({ capabilities: {}, port: 0 }, {
    get: (target, name) => (name in target ? target[name] : service(String(name))),
    set: (target, name, value) => { target[name] = value; return true; },
  });
  return { services, calls };
}

async function withServer(services, run) {
  const server = createServer(createHandler(services));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  services.port = port;
  const send = ({ method = 'GET', path, headers = {}, body }) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
  const post = (path, body = {}, headers = {}) => send({
    method: 'POST', path, body, headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers },
  });
  try {
    await run({ send, post, port });
  } finally {
    server.close();
  }
}

test('a request for another host is refused, before anything else runs', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ send }) => {
    const res = await send({ path: '/api/nav', headers: { Host: 'evil.example:4477' } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'Forbidden host');
  });
  assert.deepEqual(calls, []);
});

test('an action from another site, or not sent as JSON, is refused without being run', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    const elsewhere = await post('/api/terminal/focus', { sessionId: 'a' }, { Origin: 'https://evil.example' });
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.json.error, 'Cross-origin request refused');
    const notJson = await post('/api/terminal/focus', { sessionId: 'a' }, { 'Content-Type': 'text/plain' });
    assert.equal(notJson.status, 403);
  });
  assert.deepEqual(calls, []);
});

test('an unknown action is a 404, and a method other than GET or POST a 405', async () => {
  const { services } = fakeServices();
  await withServer(services, async ({ post, send }) => {
    assert.equal((await post('/api/nope')).status, 404);
    assert.equal((await send({ method: 'PUT', path: '/api/state' })).status, 405);
    assert.equal((await send({ path: '/api/nope' })).status, 404);
  });
});

// Each action that hands its body straight to one service method.
const DIRECT_ACTIONS = {
  '/api/prs/copilot-review': 'prService.copilotReview',
  '/api/approvals/decide': 'approvals.decide',
  '/api/terminal/focus': 'actions.focusSession',
  '/api/settings/save': 'settingsService.save',
  '/api/terminal/reply': 'actions.replyToSession',
  '/api/terminal/interrupt': 'actions.interruptSession',
  '/api/terminal/end': 'actions.endSession',
  '/api/agents/hide': 'sessionRemoval.hide',
  '/api/agents/unhide': 'sessionRemoval.unhide',
  '/api/agents/trash': 'sessionRemoval.trash',
  '/api/agents/restore': 'sessionRemoval.restore',
  '/api/terminal/answer': 'actions.answerPrompt',
  '/api/terminal/input': 'liveTerminals.input',
  '/api/terminal/resize': 'liveTerminals.resize',
  '/api/terminal/ack': 'liveTerminals.ack',
  '/api/tasks/new': 'tasks.startTask',
  '/api/tasks/trust': 'taskStarts.trust',
  '/api/worktrees/cleanup': 'cleanup.cleanUpWorktree',
  '/api/terminal/resume': 'actions.resumeSession',
  '/api/terminal/open': 'actions.openWorktree',
  '/api/hub/tasks/update': 'taskHub.update',
  '/api/hub/tasks/reopen': 'taskHub.reopen',
  '/api/hub/tasks/start': 'hubStarter.start',
  '/api/hub/tasks/review': 'reviews.start',
  '/api/checks/run': 'checks.start',
  '/api/hub/ticket/status': 'ticketDetails.setStatus',
  '/api/task-tools/connect': 'taskTools.connect',
  '/api/task-tools/disconnect': 'taskTools.disconnect',
  '/api/task-tools/workspace': 'taskTools.chooseWorkspace',
};

test('each action passes its body to its service and answers with what that gives', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    for (const [path, call] of Object.entries(DIRECT_ACTIONS)) {
      calls.length = 0;
      const body = { from: path };
      const res = await post(path, body);
      assert.equal(res.status, 200, path);
      assert.deepEqual(res.json, { success: true, data: { called: call } }, path);
      assert.deepEqual(calls.find((c) => c.call === call)?.args, [body], path);
    }
  });
});

test('a PR review agent started or discarded tells the PRs page', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    assert.equal((await post('/api/prs/review', { repo: 'acme/shop', number: 1 })).status, 200);
    assert.equal((await post('/api/prs/review/discard', { repo: 'acme/shop', number: 1 })).status, 200);
  });
  assert.deepEqual(calls.map((c) => c.call), ['prReviews.start', 'prService.reviewsChanged', 'prReviews.discard', 'prService.reviewsChanged']);
});

test('a refusal is sent with its status and words; anything else is a 500 that says nothing of the cause', async () => {
  const { services } = fakeServices({
    'actions.focusSession': () => { throw new ActionError(409, 'That session has ended'); },
    'actions.endSession': () => { throw new Error('secret /Users/someone/path'); },
  });
  const logged = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => { logged.push(String(text)); return true; };
  try {
    await withServer(services, async ({ post }) => {
      const refused = await post('/api/terminal/focus', {});
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.json, { success: false, error: 'That session has ended' });
      const broken = await post('/api/terminal/end', {});
      assert.equal(broken.status, 500);
      assert.doesNotMatch(broken.json.error, /secret/);
    });
  } finally {
    process.stderr.write = write;
  }
  assert.match(logged.join(''), /secret/);
});

test('a body that is not JSON is a 400, and one too big a 413, before the service runs', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    const bad = await post('/api/terminal/focus', '{not json');
    assert.equal(bad.status, 400);
    const big = await post('/api/terminal/focus', { text: 'x'.repeat(200 * 1024) });
    assert.equal(big.status, 413);
  });
  assert.deepEqual(calls, []);
});

test('a body as big as the longest field a service accepts gets through', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    // Settings' PR review instructions are up to 20,000 characters, sent with the rest of the form;
    // each character can take 4 bytes.
    const settings = await post('/api/settings/save', { prReview: { instructions: '🔍'.repeat(20_000) }, roots: ['/code'] });
    assert.equal(settings.status, 200);
    // A task's notes are up to 10,000 characters.
    const task = await post('/api/hub/tasks/update', { id: 't1', notes: 'é'.repeat(10_000) });
    assert.equal(task.status, 200);
  });
  assert.deepEqual(calls.map((c) => c.call), ['settingsService.save', 'taskHub.update']);
});

test('a hook sent from a browser (with an Origin) is refused', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    const res = await post('/hooks/permission-request', { tool_name: 'Bash' });
    assert.equal(res.status, 403);
  });
  assert.deepEqual(calls, []);
});

test('every answer carries the security headers', async () => {
  const { services } = fakeServices({ 'stateService.getSessions': async () => ({ repos: [] }), 'prService.forBadges': async () => ({ authored: [], reviewRequested: [] }) });
  await withServer(services, async ({ send }) => {
    const res = await send({ path: '/api/nope' });
    assert.match(res.headers['content-security-policy'], /default-src/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });
});
