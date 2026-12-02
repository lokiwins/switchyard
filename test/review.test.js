import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  REVIEWER_SETTINGS, createReviews, taskFacts, withReviews,
} from '../src/review.js';

const SESSION = '0b6f1c2e-4a8d-4c1e-9f3a-2d5e6f7a8b9c';

test("the task is the review's intent: its title, its notes and checks, and what it's compared with", () => {
  const facts = taskFacts({
    task: { id: 'sy-wrk001', title: 'Fix the totals', notes: 'Round half up.\nKeep the API.' },
    repo: { name: 'shop' },
    branch: 'sy-wrk001-totals',
    base: 'sy-lead01-build',
    checks: [{ name: 'test', state: 'failed', outOfDate: false }, { name: 'lint', state: 'passed', outOfDate: true }],
    files: ['src/totals.js'],
  });
  assert.deepEqual(facts, {
    what: 'Task sy-wrk001 in shop, on branch sy-wrk001-totals',
    title: 'Fix the totals',
    description: 'Round half up.\nKeep the API.\n\nIts checks: test failed, lint passed (out of date).',
    base: 'sy-lead01-build',
    head: 'sy-wrk001-totals',
    files: ['src/totals.js'],
  });
});

test('the reviewer may read and look at git history, never edit', () => {
  assert.deepEqual(REVIEWER_SETTINGS.permissions.deny, ['Edit', 'Write', 'NotebookEdit', 'Bash(git * --output*)', 'Bash(git * --no-index*)']);
  for (const rule of ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)']) assert.ok(REVIEWER_SETTINGS.permissions.allow.includes(rule), rule);
});

// A task with a worktree, a subtask of a parent with one in the same repo, and the services faked.
// The instructions from Settings, here just enough to see what they were filled with.
const INSTRUCTIONS = 'Review {{change.what}}: {{change.title}}\n{{change.description}}\nDiff {{change.base}}...HEAD\n{{change.files}}';

function setup({ live = [], summaries = {}, tasks, full = false, withHooks, workers } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'switchyard-review-'));
  // Each worktree's HEAD, and which commits come before which (a stand-in for git).
  const heads = { '/code/shop-tests': 'c1', '/code/shop-lead': 'l1' };
  const ancestry = new Set();
  const git = async (cwd, args) => {
    if (args[0] === 'rev-parse') return `${heads[cwd]}\n`;
    if (args[0] === 'diff') return 'src/totals.js\n';
    if (args[0] === 'merge-base') {
      if (ancestry.has(`${args[2]}<${args[3]}`)) return '';
      throw new Error('not an ancestor');
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  let all = tasks ?? [
    { id: 'sy-lead01', title: 'Build receipts', notes: '', links: [], closedAs: null },
    { id: 'sy-wrk001', title: 'Fix the totals', notes: 'Round half up.', links: [], parentId: 'sy-lead01', closedAs: null },
  ];
  const repos = [{
    name: 'shop', mainPath: '/code/shop', worktrees: [
      { path: '/code/shop', branch: 'main', isMain: true },
      { path: '/code/shop-lead', branch: 'sy-lead01-build', isMain: false, agents: { live: [], recent: [] } },
      { path: '/code/shop-tests', branch: 'sy-wrk001-totals', isMain: false, agents: { live, recent: [] } },
    ],
  }];
  const typed = [];
  const taskHub = {
    list: async () => all,
    noteReview: async (id, review) => { all = all.map((t) => (t.id === id ? { ...t, reviews: [review] } : t)); return review; },
  };
  const tmux = {
    hasWindow: async () => false,
    newWindow: async (options) => { typed.push(['window', options]); return { window: '@9', pane: '%9' }; },
    sendLine: async (pane, text) => typed.push(['type', pane, text]),
    killWindow: async () => {},
  };
  const tracked = [];
  const provider = {
    label: 'Claude Code', takesLaunchOptions: true, command: 'claude',
    launchCommand: (prompt, options) => JSON.stringify({ prompt, ...options }),
  };
  const reviews = createReviews({
    taskHub, tmux, provider: () => provider, getRepos: async () => repos,
    checkResults: async () => ({ '/code/shop-tests': [{ name: 'test', state: 'failed', outOfDate: false }] }),
    readSession: async (cwd, sessionId) => summaries[`${cwd} ${sessionId}`] ?? null,
    instructions: () => INSTRUCTIONS,
    git,
    defaultBranch: async () => 'origin/main',
    dir,
    newSessionId: () => SESSION,
    now: () => 1000,
    starts: { track: (start) => tracked.push(start) },
    limit: { check: async () => { if (full) throw Object.assign(new Error('3 agents are running'), { status: 409 }); } },
    ...(withHooks ? { withHooks } : {}),
    ...(workers ? { workers: () => workers } : {}),
  });
  return { reviews, typed, dir, tracked, heads, ancestry, getTasks: () => all, setTasks: (next) => { all = next; } };
}

const commandOf = (typed) => JSON.parse(typed.filter((t) => t[0] === 'type').at(-1)[2]);
const instructionsIn = (dir) => readFileSync(join(dir, 'reviews', 'sy-wrk001-shop-tests.md'), 'utf8');

test('Review starts a reviewer in the worktree: its own window, a known session id, read-only settings, and the instructions from Settings', async () => {
  const { reviews, typed, dir, getTasks } = setup();
  const started = await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  assert.deepEqual(started, { sessionId: SESSION, window: 'review-shop-tests', since: null, rewritten: false });
  const [, window] = typed.find((t) => t[0] === 'window');
  assert.equal(window.cwd, '/code/shop-tests');
  assert.equal(window.name, 'review-shop-tests');
  const command = JSON.parse(typed.find((t) => t[0] === 'type')[2]);
  // Settings › Workers' default, "Your Claude default": no mode given, so it starts as your own Claude settings say.
  assert.equal(command.permissionMode, undefined);
  assert.equal(command.sessionId, SESSION);
  assert.equal(command.name, 'Review · Fix the totals');
  assert.equal(command.settings, join(dir, 'reviewer.settings.json'));
  assert.deepEqual(JSON.parse(readFileSync(command.settings, 'utf8')), REVIEWER_SETTINGS);
  assert.equal(statSync(command.settings).mode & 0o777, 0o600);
  // The instructions from Settings, filled with the task: a subtask is compared with its parent's branch in that repo.
  const file = join(dir, 'reviews', 'sy-wrk001-shop-tests.md');
  assert.equal(command.prompt, `Review the work on branch sy-wrk001-totals in this folder, for the task: Fix the totals. Your instructions are in ${file}: read that file first and follow it. Don't change any files.`);
  assert.equal(instructionsIn(dir), 'Review Task sy-wrk001 in shop, on branch sy-wrk001-totals: Fix the totals\nRound half up.\n\nIts checks: test failed.\nDiff sy-lead01-build...HEAD\n- src/totals.js');
  assert.deepEqual(getTasks().find((t) => t.id === 'sy-wrk001').reviews, [{ path: '/code/shop-tests', sessionId: SESSION, startedAt: 1000, headSha: 'c1', since: null, rewritten: false }]);
});

test('a reviewer starts in the mode Settings › Workers choose, allowed their tools too, and still can\'t edit', async () => {
  const { reviews, typed } = setup({ workers: { permissionMode: 'auto', allowedTools: ['Bash(npm test:*)'] } });
  await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  const command = commandOf(typed);
  assert.equal(command.permissionMode, 'auto');
  const { allow, deny } = JSON.parse(readFileSync(command.settings, 'utf8')).permissions;
  assert.deepEqual(allow, [...REVIEWER_SETTINGS.permissions.allow, 'Bash(npm test:*)']);
  assert.deepEqual(deny, REVIEWER_SETTINGS.permissions.deny);
});

test('a task with no parent is compared with the repo\'s default branch', async () => {
  const { reviews, dir } = setup();
  await reviews.start({ id: 'sy-lead01', path: '/code/shop-lead' });
  assert.match(readFileSync(join(dir, 'reviews', 'sy-lead01-shop-lead.md'), 'utf8'), /Diff origin\/main\.\.\.HEAD/);
});

test('Review refuses a folder that isn\'t the task\'s, a closed task, and a second review while one runs there', async () => {
  const { reviews } = setup();
  await assert.rejects(reviews.start({ id: 'sy-wrk001', path: '/code/shop-lead' }), (error) => error.status === 404);
  await assert.rejects(reviews.start({ id: 'sy-wrk001', path: '/code/shop' }), (error) => error.status === 404);
  await assert.rejects(reviews.start({ id: 'sy-nope00', path: '/code/shop-tests' }), (error) => error.status === 404);
  const closed = setup({ tasks: [{ id: 'sy-wrk001', title: 'T', notes: '', links: [], closedAs: 'done' }] });
  await assert.rejects(closed.reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' }), (error) => error.status === 409);
  const running = setup({ live: [{ sessionId: SESSION, status: 'busy' }] });
  await running.reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  await assert.rejects(running.reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' }), (error) => error.status === 409 && /already/.test(error.message));
});

test("a review's state: reviewing while its session runs without a verdict; then the verdict its report ends on, or no verdict", async () => {
  // Started long before setup's clock (1000), so it's past starting.
  const review = { path: '/code/shop-tests', sessionId: SESSION, startedAt: -10 * 60_000 };
  const statusOf = async (live, lastReply) => {
    const { reviews } = setup({ summaries: lastReply === undefined ? {} : { [`/code/shop-tests ${SESSION}`]: { lastReply } } });
    return reviews.status(review, live ? [{ sessionId: SESSION, status: 'busy' }] : []);
  };
  assert.equal((await statusOf(true, undefined)).state, 'reviewing');
  assert.equal((await statusOf(true, 'Reading the diff…')).state, 'reviewing');
  assert.deepEqual(await statusOf(false, '**Summary:** covered.\n**Verdict:** `Approve`'), {
    path: '/code/shop-tests', sessionId: SESSION, startedAt: -10 * 60_000, live: false, state: 'approve', summary: '**Summary:** covered.\n**Verdict:** `Approve`', outdated: false,
  });
  assert.equal((await statusOf(true, '**Verdict:** Request Changes: tax is skipped.')).state, 'changes');
  assert.equal((await statusOf(false, 'Verdict: Needs Clarification (rounding of negatives?)')).state, 'clarify');
  assert.equal((await statusOf(false, 'I could not finish.')).state, 'no verdict');
  assert.equal((await statusOf(false, 'I could not finish.')).state, 'no verdict');
});

test('each worktree line gets its latest review, and the reviewer\'s session isn\'t taken for the work\'s own', () => {
  const tasks = [{
    id: 'sy-wrk001',
    work: [{ path: '/code/shop-tests', live: [{ sessionId: 'worker' }, { sessionId: SESSION }], recent: [{ sessionId: SESSION }] }],
  }];
  const statuses = { 'sy-wrk001': [{ path: '/code/shop-tests', sessionId: SESSION, state: 'reviewing' }] };
  const [task] = withReviews(tasks, statuses);
  assert.deepEqual(task.work[0].live, [{ sessionId: 'worker' }]);
  assert.deepEqual(task.work[0].recent, []);
  assert.equal(task.work[0].review.state, 'reviewing');
  assert.equal(task.work[0].review.session.sessionId, SESSION, 'the running reviewer, for its controls');
});

test('a review just started, before its session shows up, is reviewing, not without a verdict', async () => {
  const { reviews } = setup();
  const review = { path: '/code/shop-tests', sessionId: SESSION, startedAt: 1000 };
  // setup's clock says 1000: started just now, no session or transcript yet.
  assert.equal((await reviews.status(review, [])).state, 'reviewing');
  assert.equal((await reviews.status({ ...review, startedAt: 1000 - 3 * 60_000 }, [])).state, 'no verdict');
});

test('the reviewer\'s pane is watched as it starts, so a folder Claude asks to trust asks on the task\'s row', async () => {
  const { reviews, tracked } = setup();
  await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  assert.deepEqual(tracked, [{ path: '/code/shop-tests', place: 'switchyard:review-shop-tests', pane: '%9', command: 'claude' }]);
});

test('a reviewer showing a prompt needs you, even after its verdict (it may be asking about it)', async () => {
  const review = { path: '/code/shop-tests', sessionId: SESSION, startedAt: -10 * 60_000 };
  const asking = [{ sessionId: SESSION, status: 'idle', needsYou: true }];
  assert.equal((await setup().reviews.status(review, asking)).state, 'needs you');
  const done = setup({ summaries: { [`/code/shop-tests ${SESSION}`]: { lastReply: '**Verdict:** `Approve`' } } });
  assert.equal((await done.reviews.status(review, asking)).state, 'needs you');
});

test('the review reads with more of the plain read-only commands allowed, so it asks you less', () => {
  for (const rule of ['Bash(cat:*)', 'Bash(ls:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)']) assert.ok(REVIEWER_SETTINGS.permissions.allow.includes(rule), rule);
});

test('over the running-agents limit, a review isn\'t started', async () => {
  const { reviews, typed, getTasks } = setup({ full: true });
  await assert.rejects(reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' }), (error) => error.status === 409);
  assert.deepEqual(typed, []);
  assert.equal(getTasks().find((t) => t.id === 'sy-wrk001').reviews, undefined);
});

test('a reviewer\'s settings carry switchyard\'s session event hooks too', async () => {
  const { reviews, typed } = setup({ withHooks: (settings) => ({ ...settings, hooks: { Stop: ['switchyard'] } }) });
  await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  const command = JSON.parse(typed.find((t) => t[0] === 'type')[2]);
  assert.deepEqual(JSON.parse(readFileSync(command.settings, 'utf8')), { ...REVIEWER_SETTINGS, hooks: { Stop: ['switchyard'] } });
});

const LAST_REPORT = '**Blockers:** `totals.js:4` skips tax.\n**Verdict:** `Request Changes`';

/** A task whose worktree was reviewed at commit c1, with that review's report. */
function reviewedBefore() {
  const world = setup({ summaries: { [`/code/shop-tests ${SESSION}`]: { lastReply: LAST_REPORT } } });
  world.setTasks(world.getTasks().map((t) => (t.id === 'sy-wrk001'
    ? { ...t, reviews: [{ path: '/code/shop-tests', sessionId: SESSION, startedAt: -10 * 60_000, headSha: 'c1', since: null, rewritten: false }] }
    : t)));
  return world;
}

test('Review again after new commits reviews only those, given the last report to check against', async () => {
  const { reviews, typed, dir, heads, ancestry, getTasks } = reviewedBefore();
  heads['/code/shop-tests'] = 'c2';
  ancestry.add('c1<c2');
  const started = await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  assert.deepEqual([started.since, started.rewritten], ['c1', false]);
  const previous = join(dir, 'reviews', 'sy-wrk001-shop-tests.previous.md');
  assert.equal(readFileSync(previous, 'utf8'), `${LAST_REPORT}\n`);
  const instructions = instructionsIn(dir);
  assert.ok(instructions.includes('### Since the last review') && instructions.includes('git diff c1..HEAD') && instructions.includes(previous));
  assert.match(commandOf(typed).prompt, /^Re-review the new commits on branch sy-wrk001-totals since c1 in this folder/);
  assert.deepEqual(getTasks().find((t) => t.id === 'sy-wrk001').reviews.at(-1), { path: '/code/shop-tests', sessionId: SESSION, startedAt: 1000, headSha: 'c2', since: 'c1', rewritten: false });
});

test('a worktree whose history was rewritten since its review (a rebase, a reset) is reviewed in full', async () => {
  const { reviews, typed, dir, heads } = reviewedBefore();
  heads['/code/shop-tests'] = 'r1';
  const started = await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  assert.deepEqual([started.since, started.rewritten], [null, true]);
  assert.doesNotMatch(instructionsIn(dir), /Since the last review/);
  assert.match(commandOf(typed).prompt, /^Review the work on branch/);
});

test('with no new commits since, Review again reviews it all again', async () => {
  const { reviews, dir } = reviewedBefore();
  const started = await reviews.start({ id: 'sy-wrk001', path: '/code/shop-tests' });
  assert.deepEqual([started.since, started.rewritten], [null, false]);
  assert.doesNotMatch(instructionsIn(dir), /Since the last review/);
});

test('a review says when its worktree has moved on since, so the page can offer to review the new commits', async () => {
  const { reviews, heads } = setup();
  const review = { path: '/code/shop-tests', sessionId: SESSION, startedAt: -10 * 60_000, headSha: 'c1' };
  assert.equal((await reviews.status(review, [])).outdated, false);
  heads['/code/shop-tests'] = 'c2';
  assert.equal((await reviews.status(review, [])).outdated, true);
});
