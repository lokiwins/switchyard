import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { branchFacts, createReviews, withWorktreeReviews } from '../src/review.js';

// Review on any worktree: no task or PR says what the branch is for, so the reviewer judges the code on its own merits.

const SESSION = '0b6f1c2e-4a8d-4c1e-9f3a-2d5e6f7a8b9c';
const SECOND = '1c7a2d3f-5b9e-4d2f-8a4b-3e6f7a8b9c0d';
const INSTRUCTIONS = 'Review {{change.what}}: {{change.title}}\n{{change.description}}\nDiff {{change.base}}...HEAD\n{{change.files}}';

test('a branch with no task or PR has no stated intent: its code is judged on its own merits', () => {
  const facts = branchFacts({ repo: { name: 'shop' }, branch: 'spike-cache', base: 'origin/main', files: ['src/cache.js'] });
  assert.equal(facts.what, 'Branch spike-cache in shop');
  assert.equal(facts.title, 'none stated');
  assert.match(facts.description, /no task or pull request/i);
  assert.match(facts.description, /own merits/);
  assert.deepEqual({ base: facts.base, head: facts.head, files: facts.files }, { base: 'origin/main', head: 'spike-cache', files: ['src/cache.js'] });
});

function setup({ live = [], summaries = {}, tasks = [], dir = mkdtempSync(join(tmpdir(), 'switchyard-wt-review-')) } = {}) {
  const heads = { '/code/shop-spike': 'c1', '/code/shop': 'm1', '/code/shop-review-7': 'p1' };
  const ahead = { '/code/shop-spike': '2', '/code/shop': '0' };
  const ancestry = new Set();
  const git = async (cwd, args) => {
    if (args[0] === 'rev-parse') return `${heads[cwd]}\n`;
    if (args[0] === 'rev-list') return `${ahead[cwd] ?? '0'}\n`;
    if (args[0] === 'diff') return 'src/cache.js\n';
    if (args[0] === 'merge-base') {
      if (ancestry.has(`${args[2]}<${args[3]}`)) return '';
      throw new Error('not an ancestor');
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const liveSessions = { value: live };
  const repos = () => [{
    name: 'shop', mainPath: '/code/shop', worktrees: [
      { path: '/code/shop', branch: 'main', isMain: true, agents: { live: [], recent: [] } },
      { path: '/code/shop-spike', branch: 'spike-cache', isMain: false, agents: { live: liveSessions.value, recent: [] } },
      { path: '/code/shop-review-7', branch: null, detached: true, isMain: false, agents: { live: [], recent: [] } },
      { path: '/code/shop-gone', branch: 'gone', prunable: true, isMain: false, agents: { live: [], recent: [] } },
    ],
  }];
  const typed = [];
  const tmux = {
    hasWindow: async () => false,
    newWindow: async (options) => { typed.push(['window', options]); return { window: '@9', pane: '%9' }; },
    sendLine: async (pane, text) => typed.push(['type', pane, text]),
    killWindow: async () => {},
  };
  const provider = {
    label: 'Claude Code', takesLaunchOptions: true, command: 'claude',
    launchCommand: (prompt, options) => JSON.stringify({ prompt, ...options }),
  };
  const ids = [SESSION, SECOND];
  const reviews = createReviews({
    taskHub: { list: async () => tasks, noteReview: async () => {} },
    tmux, provider: () => provider, getRepos: async () => repos(),
    checkResults: async () => ({}),
    readSession: async (cwd, sessionId) => summaries[`${cwd} ${sessionId}`] ?? null,
    instructions: () => INSTRUCTIONS,
    git,
    defaultBranch: async () => 'origin/main',
    dir,
    newSessionId: () => ids.shift() ?? SECOND,
    now: () => 1000,
  });
  return { reviews, typed, dir, heads, ancestry, liveSessions, repos };
}

const commandOf = (typed) => JSON.parse(typed.filter((t) => t[0] === 'type').at(-1)[2]);
const fileIn = (prompt) => /instructions are in (\S+?):/.exec(prompt)?.[1] ?? '';

test("Review on a worktree starts a reviewer there, told Settings' instructions with no stated intent", async () => {
  const { reviews, typed } = setup();
  const started = await reviews.startWorktree({ path: '/code/shop-spike' });
  assert.deepEqual(started, { sessionId: SESSION, window: 'review-shop-spike', since: null, rewritten: false });
  const [, window] = typed.find((t) => t[0] === 'window');
  assert.equal(window.cwd, '/code/shop-spike');
  const command = commandOf(typed);
  assert.equal(command.name, 'Review · spike-cache');
  // Settings › Workers' default, "Your Claude default": no mode given, so it starts as your own Claude settings say.
  assert.equal(command.permissionMode, undefined);
  const file = fileIn(command.prompt);
  assert.equal(command.prompt, `Review the work on branch spike-cache in this folder. Your instructions are in ${file}: read that file first and follow it. Don't change any files.`);
  assert.match(readFileSync(file, 'utf8'), /^Review Branch spike-cache in shop: none stated\n.*own merits.*\nDiff origin\/main\.\.\.HEAD\n- src\/cache\.js$/s);
});

test("a worktree's review shows on its row, kept across restarts, with the reviewer's session apart from the worktree's own", async () => {
  const { reviews, dir, liveSessions, repos } = setup();
  await reviews.startWorktree({ path: '/code/shop-spike' });
  const reviewer = { sessionId: SESSION, status: 'busy' };
  const own = { sessionId: 'own', status: 'idle' };
  liveSessions.value = [own, reviewer];
  const statuses = await reviews.forWorktrees(repos());
  assert.equal(statuses['/code/shop-spike'].state, 'reviewing');
  assert.equal(statuses['/code/shop-spike'].headSha, 'c1');
  const [repo] = withWorktreeReviews(repos(), statuses);
  const row = repo.worktrees.find((w) => w.path === '/code/shop-spike');
  assert.deepEqual(row.agents.live, [own]);
  assert.equal(row.review.state, 'reviewing');
  assert.deepEqual(row.review.session, reviewer);
  assert.equal(repo.worktrees.find((w) => w.path === '/code/shop').review, undefined);
  // A new server reads the reviews back.
  const again = setup({ dir, live: [], summaries: { [`/code/shop-spike ${SESSION}`]: { lastReply: 'Fine.\n\n**Verdict:** Approve' } } });
  assert.equal((await again.reviews.forWorktrees(again.repos()))['/code/shop-spike'].state, 'approve');
});

test("the reviewer's ended session isn't offered as the worktree's last one to resume", () => {
  const repos = [{ name: 'shop', mainPath: '/code/shop', worktrees: [{
    path: '/code/shop-spike', agents: { live: [], last: { sessionId: SESSION }, recent: [{ sessionId: SESSION }, { sessionId: 'own' }] },
  }] }];
  const [repo] = withWorktreeReviews(repos, { '/code/shop-spike': { path: '/code/shop-spike', sessionId: SESSION, state: 'approve' } });
  assert.equal(repo.worktrees[0].agents.last, null);
  assert.deepEqual(repo.worktrees[0].agents.recent, [{ sessionId: 'own' }]);
});

test("Review refuses what it can't review: a folder that isn't a worktree, a missing or detached one, one with nothing new, one already reviewing", async () => {
  const { reviews, liveSessions } = setup();
  const refused = (path, status, words) => assert.rejects(reviews.startWorktree({ path }), (error) => error.status === status && words.test(error.message));
  await refused('/code/elsewhere', 404, /isn't one of your worktrees/);
  await refused('/code/shop-gone', 409, /missing/);
  await refused('/code/shop-review-7', 409, /isn't on a branch/);
  await refused('/code/shop', 409, /Nothing to review: main has no commits that aren't on origin\/main/);
  await reviews.startWorktree({ path: '/code/shop-spike' });
  liveSessions.value = [{ sessionId: SESSION, status: 'busy' }];
  await refused('/code/shop-spike', 409, /already running/);
});

test("a task's worktree is reviewed from the Tasks page, where the reviewer is told what the task is for", async () => {
  const task = { id: 'sy-wrk001', title: 'Fix', notes: '', links: [], closedAs: null, attached: [{ repo: '/code/shop', branch: 'spike-cache' }] };
  const { reviews } = setup({ tasks: [task] });
  await assert.rejects(reviews.startWorktree({ path: '/code/shop-spike' }), (error) => error.status === 409 && /Tasks page/.test(error.message));
  // A closed task's worktree is anyone's.
  const closed = setup({ tasks: [{ ...task, closedAs: 'done' }] });
  assert.equal((await closed.reviews.startWorktree({ path: '/code/shop-spike' })).sessionId, SESSION);
});

test('Review new commits on a worktree reviews just those, given the last report; a rewritten history, all of it', async () => {
  const report = 'Blocker: the cache never expires.\n\n**Verdict:** Request Changes';
  const { reviews, typed, heads, ancestry } = setup({ summaries: { [`/code/shop-spike ${SESSION}`]: { lastReply: report } } });
  await reviews.startWorktree({ path: '/code/shop-spike' });
  heads['/code/shop-spike'] = 'c2';
  ancestry.add('c1<c2');
  const statuses = await reviews.forWorktrees(setup().repos());
  assert.equal(statuses['/code/shop-spike'].outdated, true);
  const again = await reviews.startWorktree({ path: '/code/shop-spike' });
  assert.deepEqual(again, { sessionId: SECOND, window: 'review-shop-spike', since: 'c1', rewritten: false });
  const command = commandOf(typed);
  assert.match(command.prompt, /^Re-review the new commits on branch spike-cache since c1 in this folder\./);
  const told = readFileSync(fileIn(command.prompt), 'utf8');
  assert.match(told, /### Since the last review/);
  const previous = /report is in (\S+\.md)\./.exec(told)?.[1] ?? '';
  assert.equal(readFileSync(previous, 'utf8'), `${report}\n`);
  // Then rebased: nothing to build on.
  heads['/code/shop-spike'] = 'r1';
  const rebased = await reviews.startWorktree({ path: '/code/shop-spike' });
  assert.equal(rebased.since, null);
  assert.equal(rebased.rewritten, true);
  assert.equal(existsSync(previous), false);
});
