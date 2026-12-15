import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/http/handler.js';
import { ActionError } from '../src/errors.js';
import { POST_ROUTES } from '../src/http/post-routes.js';
import { ACTION_BODIES } from '../shared/actions.ts';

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
        const json = /json/.test(res.headers['content-type'] ?? '') && text ? JSON.parse(text) : null;
        resolve({ status: res.statusCode, headers: res.headers, json, text });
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
  '/api/worktrees/leftovers/trash': 'leftovers.removeLeftover',
  '/api/terminal/resume': 'actions.resumeSession',
  '/api/terminal/open': 'actions.openWorktree',
  '/api/hub/tasks/update': 'taskHub.update',
  '/api/hub/tasks/reopen': 'taskHub.reopen',
  '/api/hub/tasks/start': 'hubStarter.start',
  '/api/hub/tasks/review': 'reviews.start',
  '/api/worktrees/review': 'reviews.startWorktree',
  '/api/checks/run': 'checks.start',
  '/api/hub/ticket/status': 'ticketDetails.setStatus',
  '/api/task-tools/connect': 'taskTools.connect',
  '/api/task-tools/disconnect': 'taskTools.disconnect',
  '/api/task-tools/workspace': 'taskTools.chooseWorkspace',
};

// A body each page sends for each action (see web/src), so every schema is shown to take what the pages send.
const PAGE_BODIES = {
  '/api/prs/copilot-review': { repo: 'acme/shop', number: 12 },
  '/api/prs/review': { repo: 'acme/shop', number: 12 },
  '/api/prs/review/discard': { repo: 'acme/shop', number: 12 },
  '/api/approvals/decide': { id: 'a1', behavior: 'deny', message: 'Use the other file' },
  '/api/terminal/focus': { sessionId: 's1-abcdef' },
  '/api/settings/save': { roots: ['/code'], agents: { stuckAfterMinutes: 'ten' }, providers: { default: 'claude', claude: { enabled: true, program: 'claude', options: '' } } },
  '/api/terminal/show-sessions': {},
  '/api/terminal/reply': { sessionId: 's1-abcdef', text: 'yes' },
  '/api/terminal/interrupt': { sessionId: 's1-abcdef' },
  '/api/terminal/end': { sessionId: 's1-abcdef' },
  '/api/agents/hide': { sessionIds: ['s1-abcdef', 's2-abcdef'] },
  '/api/agents/unhide': { sessionIds: ['s1-abcdef'] },
  '/api/agents/trash': { sessionId: 's1-abcdef' },
  '/api/agents/restore': { sessionId: 's1-abcdef' },
  '/api/terminal/answer': { sessionId: 's1-abcdef', question: null, number: 2, label: 'Yes', text: 'and add tests', amend: true },
  '/api/terminal/input': { token: null, data: 'ls\r' },
  '/api/terminal/resize': { token: 't1', cols: 120, rows: 40 },
  '/api/terminal/ack': { token: 't1', bytes: 4096 },
  '/api/tasks/new': { repo: '/code/shop', branch: '', prompt: 'Fix the login page' },
  '/api/tasks/trust': { path: '/code/shop-fix', trust: true },
  '/api/worktrees/cleanup': { path: '/code/shop-fix' },
  '/api/worktrees/leftovers/trash': { path: '/code/shop-old' },
  '/api/terminal/resume': { sessionId: 's1-abcdef' },
  '/api/terminal/open': { path: '/code/shop-fix', launch: 'shell' },
  '/api/hub/tasks/create': { title: 'Fix login', notes: '', dueOn: null, links: [], from: { worktree: '/code/shop-fix' } },
  '/api/hub/tasks/update': { id: 't1', title: 'Fix login', notes: 'Both pages', dueOn: '2026-12-24', links: ['https://example.com/1'] },
  '/api/hub/tasks/close': { id: 't1', as: 'done' },
  '/api/hub/tasks/reopen': { id: 't1' },
  '/api/hub/tasks/delete': { id: 't1' },
  '/api/hub/tasks/worktree-choice': { path: '/code/shop-fix', keep: false },
  '/api/hub/tasks/start': { id: 't1', repo: '/code/shop', lead: true },
  '/api/hub/tasks/review': { id: 't1', path: '/code/shop-fix' },
  '/api/worktrees/review': { path: '/code/shop-spike' },
  '/api/checks/run': { path: '/code/shop-fix', name: 'test' },
  '/api/hub/ticket/status': { url: 'https://github.com/acme/shop/issues/3', status: 'closed' },
  '/api/task-tools/connect': { tool: 'clickup', token: 'pk_1_abc' },
  '/api/task-tools/disconnect': { tool: 'clickup' },
  '/api/task-tools/workspace': { tool: 'clickup', workspaceId: '9' },
};

test('every action has a schema for its body, and a body a page sends to try it with', () => {
  assert.deepEqual(Object.keys(ACTION_BODIES).sort(), Object.keys(POST_ROUTES).sort());
  assert.deepEqual(Object.keys(PAGE_BODIES).sort(), Object.keys(POST_ROUTES).sort());
});

test('Start takes lead as true or false, "pydantic-ai" for switchyard\'s Pydantic AI lead, or "outside" for a lead you run yourself; nothing else', () => {
  const start = ACTION_BODIES['/api/hub/tasks/start'];
  for (const lead of [true, false, 'pydantic-ai', 'outside']) assert.equal(start.safeParse({ id: 't1', repo: '/code/shop', lead }).success, true, String(lead));
  assert.equal(start.safeParse({ id: 't1', repo: '/code/shop', lead: 'yes' }).success, false);
});

test('each action passes its body to its service and answers with what that gives', async () => {
  const { services, calls } = fakeServices();
  await withServer(services, async ({ post }) => {
    for (const [path, call] of Object.entries(DIRECT_ACTIONS)) {
      calls.length = 0;
      const body = PAGE_BODIES[path];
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
      const refused = await post('/api/terminal/focus', PAGE_BODIES['/api/terminal/focus']);
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.json, { success: false, error: 'That session has ended' });
      const broken = await post('/api/terminal/end', PAGE_BODIES['/api/terminal/end']);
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

test('a body that is not the shape its action takes is a 400 naming the field, before the service runs', async () => {
  const { services, calls } = fakeServices();
  const cases = [
    ['/api/terminal/focus', null, 'Expected a JSON object'],
    ['/api/terminal/focus', ['s1'], 'Expected a JSON object'],
    ['/api/terminal/focus', {}, 'Expected sessionId to be text'],
    ['/api/terminal/focus', { sessionId: 7 }, 'Expected sessionId to be text'],
    ['/api/terminal/focus', { sessionId: 's1-abcdef', force: true }, 'Unexpected field force'],
    ['/api/hub/tasks/reopen', { id: { $ne: null } }, 'Expected id to be text'],
    ['/api/agents/hide', { sessionIds: ['s1-abcdef', 2] }, 'Expected sessionIds.1 to be text'],
    ['/api/prs/review', { repo: 'acme/shop', number: '12' }, 'Expected number to be a number'],
    ['/api/hub/tasks/close', { id: 't1', as: 'later' }, 'Expected as to be one of: done, dropped'],
    ['/api/terminal/resize', { token: 't1', cols: 120 }, 'Expected rows to be a number'],
    ['/api/settings/save', [], 'Expected a JSON object'],
  ];
  await withServer(services, async ({ post }) => {
    for (const [path, body, error] of cases) {
      const res = await post(path, body);
      assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
      assert.equal(res.json.error, error, `${path} ${JSON.stringify(body)}`);
    }
  });
  assert.deepEqual(calls, []);
});

test('a hook body that is not an object is a 400; other fields pass to the broker as sent', async () => {
  const { services, calls } = fakeServices({ 'approvals.ask': () => ({ cancel() {}, decision: Promise.resolve(null) }) });
  await withServer(services, async ({ send }) => {
    const hook = (body) => send({ method: 'POST', path: '/hooks/permission-request', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal((await hook([])).status, 400);
    const payload = { hook_event_name: 'PermissionRequest', session_id: 's1-abcdef', tool_name: 'Bash', tool_input: { command: 'ls' }, new_field: 1 };
    assert.equal((await hook(payload)).status, 200);
  });
  assert.deepEqual(calls.map((c) => c.args[0]), [{ hook_event_name: 'PermissionRequest', session_id: 's1-abcdef', tool_name: 'Bash', tool_input: { command: 'ls' }, new_field: 1 }]);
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

const quietBadges = {
  'stateService.getSessions': async () => ({ repos: [], liveSessions: [], endedSessions: [] }),
  'prService.forBadges': async () => ({ authored: [], reviewRequested: [] }),
};

test('the board: each worktree says whether a task can be made from it, and a page that has this version gets a 304', async () => {
  const { services } = fakeServices({
    ...quietBadges,
    'stateService.getState': async () => ({ generatedAt: 5, repos: [{ name: 'shop', worktrees: [{ path: '/code/shop', branch: 'fix' }] }] }),
    'taskHub.list': async () => [],
    'taskSources.canMake': (worktree) => worktree.branch !== 'main',
    'reviews.forWorktrees': async () => ({}),
  });
  await withServer(services, async ({ send }) => {
    const first = await send({ path: '/api/state' });
    assert.equal(first.status, 200);
    assert.equal(first.json.data.repos[0].worktrees[0].canMakeTask, true);
    assert.ok(first.json.data.nav);
    const again = await send({ path: '/api/state', headers: { 'If-None-Match': first.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.text, '');
  });
});

test("the board: a worktree's review is on its row, and the reviewer's session isn't listed as the worktree's own", async () => {
  const reviewer = { sessionId: 'rev', status: 'busy' };
  const { services } = fakeServices({
    ...quietBadges,
    'stateService.getState': async () => ({ generatedAt: 5, repos: [{ name: 'shop', worktrees: [
      { path: '/code/shop-spike', branch: 'spike', agents: { live: [{ sessionId: 'own' }, reviewer], recent: [] } },
    ] }] }),
    'taskHub.list': async () => [],
    'taskSources.canMake': () => true,
    'reviews.forWorktrees': async () => ({ '/code/shop-spike': { path: '/code/shop-spike', sessionId: 'rev', state: 'reviewing' } }),
  });
  await withServer(services, async ({ send }) => {
    const [row] = (await send({ path: '/api/state' })).json.data.repos[0].worktrees;
    assert.deepEqual(row.agents.live, [{ sessionId: 'own' }]);
    assert.equal(row.review.state, 'reviewing');
    assert.deepEqual(row.review.session, reviewer);
  });
});

test("Add from ▾ lists one tracker's tickets; an unknown tracker is a 400", async () => {
  const { services, calls } = fakeServices({ ...quietBadges, 'taskTools.tasks': async () => ['clickup'], 'githubIssues.assigned': async () => ['github'] });
  await withServer(services, async ({ send }) => {
    assert.deepEqual((await send({ path: '/api/task-tools/tickets?tool=clickup' })).json.data, ['clickup']);
    assert.deepEqual((await send({ path: '/api/task-tools/tickets?tool=github&refresh=1' })).json.data, ['github']);
    const unknown = await send({ path: '/api/task-tools/tickets?tool=jira' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error, 'Unknown tracker');
  });
  assert.deepEqual(calls.find((c) => c.call === 'githubIssues.assigned').args, [{ force: true }], 'Refresh is passed on');
});

test("a task drafted from a session or from a worktree; a ticket that can't be read says why", async () => {
  const { services, calls } = fakeServices({
    ...quietBadges,
    'ticketDetails.get': async () => { throw new ActionError(404, 'That ticket is not there'); },
  });
  await withServer(services, async ({ send }) => {
    await send({ path: '/api/hub/tasks/draft?session=s1' });
    await send({ path: '/api/hub/tasks/draft?worktree=%2Fcode%2Fshop-fix' });
    const ticket = await send({ path: '/api/hub/ticket?url=https%3A%2F%2Fexample.com' });
    assert.equal(ticket.status, 404);
    assert.equal(ticket.json.error, 'That ticket is not there');
  });
  assert.deepEqual(calls.filter((c) => c.call === 'taskSources.draft').map((c) => c.args[0]), [{ sessionId: 's1' }, { worktree: '/code/shop-fix' }]);
});

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const built = existsSync(DIST);

test('a built page is sent with its own style nonce in the security policy, and is checked again each visit', { skip: !built && 'the pages are not built' }, async () => {
  const { services } = fakeServices();
  await withServer(services, async ({ send }) => {
    const page = await send({ path: '/' });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.equal(page.headers['cache-control'], 'no-cache');
    const nonce = /style-src[^;]*'nonce-([^']+)'/.exec(page.headers['content-security-policy'])?.[1];
    assert.ok(nonce, 'the policy names a nonce');
    const other = await send({ path: '/' });
    assert.notEqual(/'nonce-([^']+)'/.exec(other.headers['content-security-policy'])?.[1], nonce, 'a new one each time');
  });
});

test('a built asset is kept by the browser for good (its name changes with its content); one that is not there is a 404', { skip: !built && 'the pages are not built' }, async () => {
  const asset = readdirSync(`${DIST}/assets`).find((name) => name.endsWith('.js'));
  const { services } = fakeServices();
  await withServer(services, async ({ send }) => {
    const res = await send({ path: `/assets/${asset}` });
    assert.equal(res.status, 200);
    assert.match(res.headers['cache-control'], /immutable/);
    assert.match(res.headers['content-type'], /javascript/);
    assert.equal((await send({ path: '/assets/gone-abc123.js' })).status, 404);
  });
});

test('the theme boot script carries the theme saved in Settings, and is never cached', async () => {
  const { services } = fakeServices({ 'settingsService.view': () => ({ values: { appearance: { theme: 'ember', mode: 'dark', terminal: 'match' } } }) });
  await withServer(services, async ({ send }) => {
    const res = await send({ path: '/theme-boot.js' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.text, /"theme":"ember"/);
  });
});

test('each GET answers with its service\'s data (and the badges, where the page shows them)', async () => {
  const { services, calls } = fakeServices({
    ...quietBadges,
    'settingsService.view': () => ({ values: { github: { issueRepos: [] } } }),
    'githubIssues.allAssigned': async () => ({ connected: true, tasks: [] }),
    'taskTools.sources': async () => ({ tools: [] }),
    'taskTools.tasks': async () => ({ tasks: [] }),
    'prService.getPrs': async () => ({ authored: [], reviewRequested: [] }),
    'agentFeed.subscribe': () => () => {},
    'taskHub.list': async () => [],
    'taskStarts.list': () => [],
    'taskTools.cachedTasks': () => [],
    'approvals.pending': () => [],
  });
  services.hookInstalled = async () => false;
  const pages = {
    '/api/agents': 'liveSessions',
    '/api/nav': 'prs',
    '/api/settings': 'nav',
    '/api/github/usage': null,
    '/api/settings/github-repos': 'repos',
    '/api/task-tools': 'nav',
    '/api/task-tools/tasks': 'tasks',
    '/api/prs': 'nav',
    '/api/agents/graph?session=s1': null,
    '/api/approvals/detail?id=a1': null,
  };
  await withServer(services, async ({ send }) => {
    for (const [path, field] of Object.entries(pages)) {
      const res = await send({ path });
      assert.equal(res.status, 200, path);
      assert.equal(res.json.success, true, path);
      if (field) assert.ok(field in res.json.data, `${path} has ${field}`);
    }
  });
  assert.deepEqual(calls.find((c) => c.call === 'sessionGraphs.snapshot').args, ['s1']);
  assert.deepEqual(calls.find((c) => c.call === 'approvals.detail').args, ['a1']);
});

test("a session's graph or a prompt that isn't there is refused with its status", async () => {
  const { services } = fakeServices({
    'sessionGraphs.snapshot': async () => { throw new ActionError(404, 'No such session'); },
    'approvals.detail': async () => { throw new ActionError(410, 'That prompt was answered'); },
  });
  await withServer(services, async ({ send }) => {
    assert.equal((await send({ path: '/api/agents/graph?session=x' })).status, 404);
    const gone = await send({ path: '/api/approvals/detail?id=x' });
    assert.equal(gone.status, 410);
    assert.equal(gone.json.error, 'That prompt was answered');
  });
});

test("a session event hook from Claude Code is recorded and answered with an empty 200; a browser's is refused", async () => {
  const { services, calls } = fakeServices({ 'sessionEvents.record': async () => {} });
  const event = { hook_event_name: 'Stop', session_id: '0b8e2f6a-1c3d-4e5f-8a9b-0c1d2e3f4a5b' };
  await withServer(services, async ({ send, post }) => {
    const res = await send({ method: 'POST', path: '/hooks/session-event', headers: { 'Content-Type': 'application/json' }, body: event });
    assert.equal(res.status, 200);
    assert.equal(res.text, '');
    assert.equal((await post('/hooks/session-event', event)).status, 403);
  });
  assert.deepEqual(calls.filter((c) => c.call === 'sessionEvents.record').map((c) => c.args[0]), [event]);
});

test('an agent team hook goes to the team events as well as the session events', async () => {
  const { services, calls } = fakeServices({ 'sessionEvents.record': async () => {}, 'teamEvents.record': () => {} });
  const event = { hook_event_name: 'TeammateIdle', session_id: '0b8e2f6a-1c3d-4e5f-8a9b-0c1d2e3f4a5b', teammate_name: 'writer' };
  await withServer(services, async ({ send }) => {
    const res = await send({ method: 'POST', path: '/hooks/session-event', headers: { 'Content-Type': 'application/json' }, body: event });
    assert.equal(res.status, 200);
  });
  assert.deepEqual(calls.filter((c) => c.call === 'teamEvents.record').map((c) => c.args[0]), [event]);
});
