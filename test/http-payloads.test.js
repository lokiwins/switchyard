import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentsPayload, githubRepoChoices, hubPayload, navFor, tasksPayload } from '../src/http/payloads.js';

/*
 * What each page's data carries beyond its service's own answer. The linking
 * itself is tested in task-links.test.js; these check what's put together,
 * and that a page still gets its data when one part of it fails.
 */

const quietly = async (run) => {
  const write = process.stderr.write;
  const written = [];
  process.stderr.write = (text) => { written.push(String(text)); return true; };
  try {
    return { result: await run(), written };
  } finally {
    process.stderr.write = write;
  }
};

const never = () => new Promise(() => {});
const sessions = { repos: [], liveSessions: [{ sessionId: 's1', status: 'busy' }], endedSessions: [{ sessionId: 's0', branch: 'main' }] };
const badges = { authored: [{ stage: 'merge-conflict' }], reviewRequested: [{}] };

test('the badges use data the caller already has, and ask for nothing else', async () => {
  const nav = await navFor({ stateService: { getSessions: never }, prService: { forBadges: never } }, { state: sessions, prs: badges });
  assert.equal(nav.prs.needFixes, 1);
  assert.equal(nav.prs.reviewRequests, 1);
});

test('a badge whose data fails, or is slow, counts as none rather than holding the page up', async () => {
  const started = Date.now();
  const nav = await navFor({ stateService: { getSessions: never }, prService: { forBadges: async () => { throw new Error('offline'); } } });
  assert.ok(Date.now() - started < 2000, 'waits at most about half a second');
  assert.equal(nav.prs.count, 0);
});

function agentServices(overrides = {}) {
  const calls = [];
  return {
    calls,
    approvals: { reconcile: (data) => calls.push(['reconcile', data]), pending: () => [{ id: 'a1' }] },
    taskTools: { cachedTasks: () => [{ id: 'cu1', name: 'Fix main', customId: 'ENG-1', url: 'https://app.clickup.com/t/cu1' }] },
    taskHub: { list: async () => [] },
    taskStarts: { list: (live) => live.map((s) => ({ startedFor: s.sessionId })) },
    stateService: { getSessions: () => { throw new Error('the Agents page passes its sessions; none are asked for again'); } },
    prService: { forBadges: async () => badges },
    capabilities: { tmux: true },
    hookInstalled: async () => true,
    ...overrides,
  };
}

test("the Agents page's data: waiting prompts reconciled with the sessions, starts, badges and what its buttons can do", async () => {
  const services = agentServices();
  const data = await agentsPayload(services, sessions);
  assert.deepEqual(services.calls, [['reconcile', sessions]]);
  assert.deepEqual(data.approvals, [{ id: 'a1' }]);
  assert.deepEqual(data.taskStarts, [{ startedFor: 's1' }]);
  assert.deepEqual(data.capabilities, { tmux: true, approvalsHook: true });
  assert.equal(data.nav.prs.needFixes, 1);
  assert.equal(data.liveSessions[0].hubTask, null);
});

test('an unreadable tasks file leaves the Agents page without task links, and is logged', async () => {
  const services = agentServices({ taskHub: { list: async () => { throw new Error('EACCES: tasks.json'); } } });
  const { result, written } = await quietly(() => agentsPayload(services, sessions));
  assert.equal(result.liveSessions[0].hubTask, null);
  assert.match(written.join(''), /reading your tasks: EACCES/);
});

test('ClickUp tasks: without the local picture they still show, just unlinked, and the failure is logged', async () => {
  const services = {
    taskTools: { tasks: async ({ force }) => ({ connected: true, force, tasks: [{ id: 'cu1', name: 'Fix login' }] }) },
    stateService: { getSessions: async () => { throw new Error('git failed'); } },
    capabilities: { tmux: false },
  };
  const { result, written } = await quietly(() => tasksPayload(services, { force: true }));
  assert.equal(result.force, true, 'Refresh is passed on');
  assert.deepEqual(result.tasks, [{ id: 'cu1', name: 'Fix login', links: [] }]);
  assert.deepEqual(result.capabilities, { tmux: false });
  assert.match(written.join(''), /linking tasks to worktrees: git failed/);
});

function hubServices(stateService) {
  return {
    taskHub: { list: async () => [{ id: 't1', title: 'Fix login', state: 'open' }] },
    taskCleanup: { pending: () => [{ path: '/code/left' }] },
    stateService,
    approvals: { pending: () => [] },
    taskStarts: { list: () => [] },
    capabilities: {},
    checks: { results: async ({ repos }) => ({ asked: repos.length }), names: () => ({ shop: ['test'] }) },
    reviews: { forTasks: async () => ({}) },
    leadConfigs: async () => new Map([['t1', '/cfg/leads/t1.mcp.json']]),
    harnessLeads: async () => new Map(),
  };
}

test('the Tasks page rebuilds the quick sessions view each poll, and Refresh rescans everything', async () => {
  const asked = [];
  const stateService = {
    refreshSessions: async () => { asked.push('refresh'); return { repos: [{ name: 'shop', mainPath: '/code/shop', worktrees: [] }], liveSessions: [] }; },
    getSessions: async (options) => { asked.push(['get', options]); return { repos: [], liveSessions: [] }; },
  };
  const polled = await hubPayload(hubServices(stateService), { force: false });
  await hubPayload(hubServices(stateService), { force: true });
  assert.deepEqual(asked, ['refresh', ['get', { force: true }]]);
  assert.deepEqual(polled.repos, [{ name: 'shop', mainPath: '/code/shop' }], 'only what Start ▾ needs');
  assert.deepEqual(polled.worktreeChoices, [{ path: '/code/left' }]);
  assert.deepEqual(polled.checks, { asked: 1 });
  assert.deepEqual(polled.checkNames, { shop: ['test'] });
  assert.equal(polled.tasks[0].id, 't1');
});

test('without the local picture the Tasks page still lists your tasks, with no work under them', async () => {
  const stateService = { refreshSessions: async () => { throw new Error('git failed'); } };
  const { result } = await quietly(() => hubPayload(hubServices(stateService), { force: false }));
  assert.deepEqual(result.tasks.map((t) => [t.id, t.work]), [['t1', []]]);
  assert.deepEqual(result.repos, []);
});

test('the GitHub repos Settings offers: whether gh is signed in, its error, and the repos', async () => {
  const choices = await githubRepoChoices({
    githubIssues: { allAssigned: async () => ({ connected: false, error: 'gh is not signed in', tasks: [] }) },
    stateService: { getSessions: async () => ({ repos: [{ github: 'acme/shop' }] }) },
    settingsService: { view: () => ({ values: { github: { issueRepos: [] } } }) },
  });
  assert.equal(choices.connected, false);
  assert.equal(choices.error, 'gh is not signed in');
  assert.deepEqual(choices.repos.map((r) => [r.name, r.local]), [['acme/shop', true]]);
});

test('a task with a lead config file shows its path, for a lead run from outside; the token stays in the file', async () => {
  const stateService = { refreshSessions: async () => ({ repos: [], liveSessions: [] }) };
  const services = hubServices(stateService);
  const tasks = [{ id: 't1', title: 'Fix login' }, { id: 't2', title: 'Fix logout' }];
  const polled = await hubPayload({ ...services, taskHub: { list: async () => tasks } }, { force: false });
  assert.deepEqual(polled.tasks.map((t) => [t.id, t.leadConfig]), [['t1', '/cfg/leads/t1.mcp.json'], ['t2', null]]);
});

test('a task led by a lead switchyard runs (Pydantic AI, Codex) says which, and whether it still runs in its window', async () => {
  const stateService = { refreshSessions: async () => ({ repos: [], liveSessions: [] }) };
  const tasks = [{ id: 't1', title: 'Fix login' }, { id: 't2', title: 'Fix logout' }, { id: 't3', title: 'Fix signup' }];
  const polled = await hubPayload({
    ...hubServices(stateService),
    taskHub: { list: async () => tasks },
    harnessLeads: async () => new Map([['t1', { harness: 'pydantic-ai', running: true }], ['t2', { harness: 'codex', running: false }]]),
  }, { force: false });
  assert.deepEqual(polled.tasks.map((t) => [t.id, t.harnessLead]), [
    ['t1', { harness: 'pydantic-ai', running: true }], ['t2', { harness: 'codex', running: false }], ['t3', null],
  ]);
});
