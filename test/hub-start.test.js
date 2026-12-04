import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchForHubTask, createHubStarter, promptForHubTask } from '../src/hub-start.js';
import { MAX_NOTES_CHARS, MAX_PROMPT_BYTES } from '../shared/task-limits.ts';

const task = (overrides = {}) => ({
  id: 'sy-k3x9q2', title: 'Email a receipt after each charge', notes: '', links: [], closedAs: null, ...overrides,
});

test('a task starts on a branch named by its id and title', () => {
  assert.equal(branchForHubTask(task()), 'sy-k3x9q2-email-receipt-after-each-charge');
});

test('a task linking a ClickUp ticket starts on a CU-<id> branch, which ClickUp and the page both read', () => {
  assert.equal(branchForHubTask(task({ links: ['https://github.com/o/r/issues/1', 'https://app.clickup.com/t/86b4fx5'] })), 'CU-86b4fx5-email-receipt-after-each-charge');
  assert.equal(branchForHubTask(task({ links: ['https://app.clickup.com/t/9012345/ENG-123'] })), 'ENG-123-email-receipt-after-each-charge');
});

test('the prompt is the title, the notes on one line, then the ticket links', () => {
  assert.equal(promptForHubTask(task()), 'Email a receipt after each charge');
  assert.equal(
    promptForHubTask(task({ notes: 'Use the mailer.\n\nNo PDFs yet.', links: ['https://app.clickup.com/t/86b4fx5', 'https://github.com/o/r/issues/1'] })),
    'Email a receipt after each charge. Use the mailer. No PDFs yet. Tickets: https://app.clickup.com/t/86b4fx5 https://github.com/o/r/issues/1',
  );
});

test('any notes the task can hold can be started, as lead too', () => {
  const notes = 'x'.repeat(MAX_NOTES_CHARS);
  assert.ok(promptForHubTask(task({ notes })).includes(notes));
  assert.ok(promptForHubTask(task({ notes, links: ['https://github.com/o/r/issues/1'] }), { lead: true }).includes(notes));
});

test('a prompt too long for its window is refused, counted in bytes, saying to shorten the notes', () => {
  // Each "é" is two bytes: within the notes' character limit, but past the prompt's byte limit.
  const notes = 'é'.repeat(Math.ceil(MAX_PROMPT_BYTES / 2));
  assert.ok(notes.length <= MAX_NOTES_CHARS);
  assert.throws(() => promptForHubTask(task({ notes })), (error) => error.status === 400 && /notes/.test(error.message));
});

function setup(tasks = [task()], { fail = false } = {}) {
  const calls = [];
  const starter = createHubStarter({
    taskHub: { list: async () => tasks },
    newTask: {
      startTask: async (body) => {
        calls.push(body);
        if (fail) throw Object.assign(new Error('worktree exists'), { status: 409 });
        return { path: '/code/shop-x', branch: body.branch, session: 'switchyard', window: 'shop-x' };
      },
    },
    rediscover: async () => { calls.push('rediscover'); },
  });
  return { starter, calls };
}

test('start runs New task in the repo you chose, with the task\'s branch and prompt', async () => {
  const { starter, calls } = setup();
  const result = await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop' });
  assert.deepEqual(calls, [
    { repo: '/code/shop', branch: 'sy-k3x9q2-email-receipt-after-each-charge', prompt: 'Email a receipt after each charge' },
    // So the new worktree shows under the task now, not when the repo list next refreshes.
    'rediscover',
  ]);
  assert.equal(result.window, 'shop-x');
});

test('start refuses a task that is not there, or is closed', async () => {
  const { starter, calls } = setup([task({ closedAs: 'done' })]);
  await assert.rejects(starter.start({ id: 'sy-nope00', repo: '/code/shop' }), (error) => error.status === 404);
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop' }), (error) => error.status === 409 && /Reopen/.test(error.message));
  assert.equal(calls.length, 0);
});

test('a start that fails does not rescan', async () => {
  const { starter, calls } = setup([task()], { fail: true });
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop' }), (error) => error.status === 409);
  assert.equal(calls.includes('rediscover'), false);
});

test('start runs the agent asked for, when one is named', async () => {
  const { starter, calls } = setup();
  await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', provider: 'other' });
  assert.equal(calls[0].provider, 'other');
});

test('a subtask started in its parent\'s repo branches from the parent\'s branch; elsewhere, or before the parent has one, from the default', async () => {
  const parent = task({ id: 'sy-parent', title: 'Ship the cart' });
  const child = task({ id: 'sy-child1', title: 'Fix the totals', parentId: 'sy-parent' });
  const repos = [
    { name: 'shop', mainPath: '/code/shop', worktrees: [{ path: '/code/shop', isMain: true, branch: 'main' }, { path: '/code/shop-sy-parent', isMain: false, branch: 'sy-parent-ship-cart' }] },
    { name: 'api', mainPath: '/code/api', worktrees: [{ path: '/code/api', isMain: true, branch: 'main' }] },
  ];
  const calls = [];
  const starter = createHubStarter({
    taskHub: { list: async () => [parent, child] },
    newTask: { startTask: async (body) => { calls.push(body); return { path: '/x', branch: body.branch }; } },
    getRepos: async () => repos,
  });
  await starter.start({ id: 'sy-child1', repo: '/code/shop' });
  await starter.start({ id: 'sy-child1', repo: '/code/api' });
  assert.equal(calls[0].base, 'sy-parent-ship-cart');
  assert.equal(calls[1].base, undefined);
  await starter.start({ id: 'sy-parent', repo: '/code/shop' });
  assert.equal(calls[2].base, undefined, 'a task with no parent branches as before');
});

test('Start as lead: Claude gets switchyard\'s MCP config for this task, and is told it leads', async () => {
  const calls = [];
  const configs = [];
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: { startTask: async (body, options) => { calls.push([body, options]); return { path: '/x', branch: body.branch }; } },
    writeLeadConfig: async (id) => { configs.push(id); return { mcpConfig: `/cfg/leads/${id}.mcp.json`, settings: `/cfg/leads/${id}.settings.json` }; },
  });
  await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: true });
  assert.deepEqual(configs, ['sy-k3x9q2']);
  const [body, options] = calls[0];
  assert.deepEqual(options, { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json', settings: '/cfg/leads/sy-k3x9q2.settings.json' });
  assert.ok(body.prompt.startsWith('Email a receipt after each charge. '));
  assert.match(body.prompt, /start_worker/);
  // Told to wait for its workers rather than ask for their states over and over.
  assert.match(body.prompt, /wait_for_workers/);
  assert.match(body.prompt, /merge_worker/);
  assert.match(body.prompt, /run_checks/);
  assert.match(body.prompt, /list_workers/);
  // Told it will hear of its workers in its session, so it needn't keep asking.
  assert.match(body.prompt, /a note in your session/);
  assert.match(body.prompt, /answer_worker/);
  // Without lead, as before: no config.
  await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop' });
  assert.deepEqual(calls[1][1], {});
});

test('a subtask can\'t lead (workers are one level deep), and lead must be true or left out', async () => {
  const starter = createHubStarter({
    taskHub: { list: async () => [task({ id: 'sy-child1', parentId: 'sy-k3x9q2' }), task()] },
    newTask: { startTask: async () => ({}) },
    writeLeadConfig: async () => ({ mcpConfig: '/cfg.json', settings: '/s.json' }),
  });
  await assert.rejects(starter.start({ id: 'sy-child1', repo: '/code/shop', lead: true }), (error) => error.status === 400 && /subtask/.test(error.message));
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'yes' }), (error) => error.status === 400);
});

test('Lead from outside: the task\'s worktree and lead config file, and no session; your own agent leads with that file', async () => {
  const calls = [];
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: {
      startTask: async () => { throw new Error('no session for an outside lead'); },
      makeWorktree: async (body) => { calls.push(body); return { path: '/code/shop-x', branch: body.branch }; },
    },
    writeLeadConfig: async (id) => { calls.push(id); return { mcpConfig: `/cfg/leads/${id}.mcp.json`, settings: `/cfg/leads/${id}.settings.json` }; },
    rediscover: async () => { calls.push('rediscover'); },
  });
  const result = await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'outside' });
  assert.deepEqual(result, { path: '/code/shop-x', branch: 'sy-k3x9q2-email-receipt-after-each-charge', mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json' });
  // The worktree first, so a refused one leaves no config behind.
  assert.deepEqual(calls.slice(1), ['sy-k3x9q2', 'rediscover']);
  assert.equal(calls[0].repo, '/code/shop');
  assert.equal(calls[0].branch, 'sy-k3x9q2-email-receipt-after-each-charge');
});

test('a subtask can\'t lead from outside either', async () => {
  const starter = createHubStarter({
    taskHub: { list: async () => [task({ id: 'sy-child1', parentId: 'sy-k3x9q2' })] },
    newTask: { startTask: async () => ({}), makeWorktree: async () => ({}) },
    writeLeadConfig: async () => ({ mcpConfig: '/cfg.json', settings: '/s.json' }),
  });
  await assert.rejects(starter.start({ id: 'sy-child1', repo: '/code/shop', lead: 'outside' }), (error) => error.status === 400);
});

test('a worker (started by its lead) gets the Workers settings: its permission mode and settings file', async () => {
  const calls = [];
  const prepared = [];
  const starter = createHubStarter({
    taskHub: { list: async () => [task({ id: 'sy-child1', parentId: 'sy-k3x9q2' }), task()] },
    newTask: { startTask: async (body, options) => { calls.push(options); return { path: '/x', branch: body.branch }; } },
    prepareWorker: async (id) => { prepared.push(id); return { permissionMode: 'acceptEdits', settings: `/cfg/workers/${id}.settings.json` }; },
  });
  await starter.start({ id: 'sy-child1', repo: '/code/shop' }, { worker: true });
  assert.deepEqual(prepared, ['sy-child1']);
  assert.deepEqual(calls[0], { permissionMode: 'acceptEdits', settings: '/cfg/workers/sy-child1.settings.json' });
  // Started from the page (Start ▾), a subtask is yours: no Workers settings.
  await starter.start({ id: 'sy-child1', repo: '/code/shop', worker: true });
  assert.deepEqual(calls[1], {});
});

test('Lead with Pydantic AI: the task\'s lead config goes to switchyard\'s Pydantic AI lead, told to wait for its workers, as no notes reach it', async () => {
  const calls = [];
  const configs = [];
  const pydanticLead = { id: 'pydantic-ai', label: 'Pydantic AI', check: async () => { calls.push('checked'); } };
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: { startTask: async (body, options, given) => { calls.push([body, options, given]); return { path: '/x', branch: body.branch, provider: 'pydantic-ai' }; } },
    writeLeadConfig: async (id, options) => { configs.push([id, options]); return { mcpConfig: `/cfg/leads/${id}.mcp.json`, settings: `/cfg/leads/${id}.settings.json` }; },
    harnessLeads: { 'pydantic-ai': pydanticLead },
  });
  await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'pydantic-ai', provider: 'claude' });
  assert.equal(calls[0], 'checked', 'its model server is asked first');
  // Noted as a Pydantic AI lead, so its task shows it (and offers Restart lead) after its window closes.
  assert.deepEqual(configs, [['sy-k3x9q2', { harness: 'pydantic-ai' }]]);
  const [body, options, given] = calls[1];
  assert.equal(given.provider, pydanticLead);
  // Its window is tagged with the task it leads, so it can be counted and found again.
  assert.deepEqual(given.tags, { '@switchyard-lead': 'sy-k3x9q2' });
  assert.equal(body.provider, undefined, 'the program is switchyard\'s, whatever the request names');
  assert.deepEqual(options, { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json' });
  assert.match(body.prompt, /start_worker/);
  assert.match(body.prompt, /wait_for_workers/);
  assert.doesNotMatch(body.prompt, /a note in your session/);
});

test('Lead with Pydantic AI again, on a task whose worktree is there: it starts in that worktree, in place of its old window', async () => {
  const calls = [];
  const repos = [{ name: 'shop', mainPath: '/code/shop', worktrees: [
    { path: '/code/shop', isMain: true, branch: 'main' },
    { path: '/code/shop-sy-k3x9q2', isMain: false, branch: 'sy-k3x9q2-email-receipt-after-each-charge' },
  ] }];
  const old = { window: '@2', pane: '%3', place: 'switchyard:shop-sy-k3x9q2', running: false };
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: {
      startTask: async () => { throw new Error('no new worktree'); },
      runInWorktree: async (body, options, given) => { calls.push([body, options, given]); return { path: body.path, provider: 'pydantic-ai' }; },
    },
    getRepos: async () => repos,
    writeLeadConfig: async (id) => ({ mcpConfig: `/cfg/leads/${id}.mcp.json`, settings: '/s' }),
    harnessLeads: { 'pydantic-ai': { id: 'pydantic-ai', check: async () => {} } },
    leadWindows: { list: async () => new Map([['sy-k3x9q2', old]]) },
  });
  const result = await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'pydantic-ai' });
  assert.equal(result.path, '/code/shop-sy-k3x9q2');
  const [body, options, given] = calls[0];
  assert.equal(body.path, '/code/shop-sy-k3x9q2');
  assert.match(body.prompt, /wait_for_workers/);
  assert.deepEqual(options, { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json' });
  assert.deepEqual(given.tags, { '@switchyard-lead': 'sy-k3x9q2' });
  assert.equal(given.replace, old);
});

test('Lead with Codex: the task\'s token file goes to switchyard\'s Codex lead, told to wait for its workers', async () => {
  const calls = [];
  const configs = [];
  const codexLead = { id: 'codex', label: 'Codex', check: async () => { calls.push('checked'); } };
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: { startTask: async (body, options, given) => { calls.push([body, options, given]); return { path: '/x', branch: body.branch, provider: 'codex' }; } },
    writeLeadConfig: async (id, options) => {
      configs.push([id, options]);
      return { mcpConfig: `/cfg/leads/${id}.mcp.json`, settings: `/cfg/leads/${id}.settings.json`, mcpHeaders: `/cfg/leads/${id}.headers.json` };
    },
    harnessLeads: { 'pydantic-ai': { id: 'pydantic-ai', check: async () => { throw new Error('not this one'); } }, codex: codexLead },
  });
  await starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'codex' });
  assert.equal(calls[0], 'checked', 'whether Codex is there is asked first');
  assert.deepEqual(configs, [['sy-k3x9q2', { harness: 'codex' }]]);
  const [body, options, given] = calls[1];
  assert.equal(given.provider, codexLead);
  assert.deepEqual(given.tags, { '@switchyard-lead': 'sy-k3x9q2' });
  assert.deepEqual(options, { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json', mcpHeaders: '/cfg/leads/sy-k3x9q2.headers.json' });
  assert.match(body.prompt, /wait_for_workers/);
  assert.doesNotMatch(body.prompt, /a note in your session/);
});

test('a lead of an unknown kind is refused', async () => {
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: { startTask: async () => { throw new Error('not started'); } },
    writeLeadConfig: async () => ({ mcpConfig: '/m', settings: '/s' }),
  });
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'gemini' }), (error) => error.status === 400 && /codex/.test(error.message));
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'codex' }), (error) => error.status === 501 && /Codex/.test(error.message));
});

test('Lead with Pydantic AI is refused when it is not set up, and for a subtask', async () => {
  const child = task({ id: 'sy-child1', parentId: 'sy-k3x9q2' });
  const starter = createHubStarter({
    taskHub: { list: async () => [task(), child] },
    newTask: { startTask: async () => { throw new Error('not started'); } },
    writeLeadConfig: async () => ({ mcpConfig: '/m', settings: '/s' }),
  });
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'pydantic-ai' }), (error) => error.status === 501);
  await assert.rejects(starter.start({ id: 'sy-child1', repo: '/code/shop', lead: 'pydantic-ai' }), (error) => error.status === 400);
});

test('a Pydantic AI lead whose model server isn\'t answering is refused before anything is made', async () => {
  const made = [];
  const starter = createHubStarter({
    taskHub: { list: async () => [task()] },
    newTask: { startTask: async () => { made.push('started'); return {}; } },
    writeLeadConfig: async (id) => { made.push(id); return { mcpConfig: '/m', settings: '/s' }; },
    harnessLeads: { 'pydantic-ai': { id: 'pydantic-ai', check: async () => { throw Object.assign(new Error('LM Studio is not answering'), { status: 409 }); } } },
  });
  await assert.rejects(starter.start({ id: 'sy-k3x9q2', repo: '/code/shop', lead: 'pydantic-ai' }), (error) => error.status === 409);
  assert.deepEqual(made, []);
});
