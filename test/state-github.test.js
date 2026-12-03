import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createSwrCache } from '../src/cache.js';
import { createStateService } from '../src/state.js';
import { createStatusTracker } from '../src/status-tracker.js';

// A real repo with a linked worktree on "feat" and a GitHub remote; GitHub itself is faked.
let root;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' });

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'switchyard-state-')));
  execFileSync('git', ['init', '-q', '-b', 'main', join(root, 'web')]);
  git(join(root, 'web'), 'commit', '-q', '--allow-empty', '-m', 'init');
  git(join(root, 'web'), 'remote', 'add', 'origin', 'git@github.com:acme/web.git');
  git(join(root, 'web'), 'worktree', 'add', '-q', join(root, 'web-feat'), '-b', 'feat');
});
after(() => rm(root, { recursive: true, force: true }));

const claude = {
  liveSessions: async () => [],
  latestSession: async () => null,
  recentSessions: async () => [],
  endedSessions: async () => [],
};
const openPr = { number: 5, state: 'OPEN', headRefName: 'feat', title: 'Feat', url: 'https://github.com/acme/web/pull/5', updatedAt: '2026-11-01T00:00:00Z' };

/**
 * The service over the fake GitHub. `github.checks` is the state a PR's checks fetch answers with,
 * and `github.head` the PR's last commit as the branch lookup reports it; both can change mid-test.
 */
function setup({ synced = true, now = Date.now, github: remote = { checks: 'pending', head: 'aaa111' } } = {}) {
  const calls = { branchPrs: [], details: [], statuses: 0 };
  const tracker = createStatusTracker();
  const service = createStateService({
    config: { roots: [root] },
    agents: claude,
    cache: createSwrCache({ now }),
    now,
    // The real tracker, counting how often git status is asked for.
    statusTracker: { ...tracker, statuses: (worktrees) => { calls.statuses += 1; return tracker.statuses(worktrees); } },
    github: {
      fetchBranchPrs: async (requests) => {
        calls.branchPrs.push(requests);
        return { byRepo: { 'acme/web': [{ ...openPr, headRefOid: remote.head }] }, errors: [] };
      },
      fetchPrDetails: async (refs) => { calls.details.push(refs); return [{ checks: { state: remote.checks }, mergeStateStatus: 'BLOCKED' }]; },
    },
    prSnapshot: () => ({
      loaded: true,
      authored: [{ number: 5, url: openPr.url, repository: { nameWithOwner: 'acme/web' } }],
      entries: new Map(synced
        ? [['acme/web#5', { pr: { checks: { state: 'failing' }, mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', isDraft: false } }]]
        : []),
    }),
  });
  return { service, calls, close: () => tracker.close() };
}

const featWorktree = (state) => state.repos[0].worktrees.find((w) => w.branch === 'feat');

test("one batched query finds every branch's PR, and the PR sync supplies its checks", async () => {
  const { service, calls, close } = setup();
  const state = await service.getState();
  close();
  assert.deepEqual(calls.branchPrs, [[{ repo: 'acme/web', branches: ['feat'] }]]);
  assert.deepEqual(calls.details, []);
  const pr = featWorktree(state).pr;
  assert.equal(pr.number, 5);
  assert.equal(pr.checks.state, 'failing');
  assert.equal(pr.reviewDecision, 'APPROVED');
  assert.ok(featWorktree(state).flags.includes('checks-failing'));
});

test("a PR the sync doesn't track (someone else's) still gets its checks fetched", async () => {
  const { service, calls, close } = setup({ synced: false });
  const state = await service.getState();
  close();
  assert.deepEqual(calls.details, [[{ repo: 'acme/web', number: 5 }]]);
  assert.equal(featWorktree(state).pr.checks.state, 'pending');
});

const waitFor = async (condition) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 20));
};

test('once a new worktree shows up, its branch is looked up right away instead of after the PR cache expires', async () => {
  let time = 0;
  const { service, calls, close } = setup({ now: () => time });
  await service.getState();
  git(join(root, 'web'), 'worktree', 'add', '-q', join(root, 'web-fix'), '-b', 'fix');

  // Everything is stale: this rebuild still sees the old repo list but refreshes it (and the PRs) in the background.
  time += 61_000;
  await service.getState();
  await waitFor(() => calls.branchPrs.length >= 2);
  await new Promise((r) => setTimeout(r, 50));

  // A few seconds later the PR data is fresh, but the branch list has changed, so it is fetched again now.
  time += 4_000;
  await service.getState();
  await waitFor(() => calls.branchPrs.length >= 3);
  close();
  assert.deepEqual(calls.branchPrs.at(-1), [{ repo: 'acme/web', branches: ['feat', 'fix'] }]);
});

test("with only Tasks or Agents open, the PR links they borrow are kept fresh without git status in every worktree", async () => {
  let time = 1_000_000;
  const { service, calls, close } = setup({ now: () => time });
  await service.getState();
  const before = { branchPrs: calls.branchPrs.length, statuses: calls.statuses };

  // Five minutes on, with only the sessions view asked for (the Tasks or Agents page polling).
  time += 5 * 60_000 + 1;
  await service.getSessions();
  await waitFor(() => calls.branchPrs.length > before.branchPrs);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.branchPrs.length, before.branchPrs + 1, "the branches' PRs are looked up again");
  assert.equal(calls.statuses, before.statuses, 'no git status');

  // And not again until it's five minutes stale once more.
  time += 60_000;
  await service.getSessions();
  await new Promise((r) => setTimeout(r, 50));
  close();
  assert.equal(calls.branchPrs.length, before.branchPrs + 1);
});

/** Move the clock on, build again, and let any background refresh finish. */
async function rebuildAfter(service, clock, ms) {
  clock.time += ms;
  await service.getState();
  await new Promise((r) => setTimeout(r, 50));
}

test("another person's PR whose checks have finished isn't asked about again for 10 minutes, while its commit stays the same", async () => {
  const clock = { time: 2_000_000 };
  const { service, calls, close } = setup({ synced: false, now: () => clock.time, github: { checks: 'passing', head: 'aaa111' } });
  await service.getState();
  assert.equal(calls.details.length, 1);
  // Past the 90 seconds a running check is rechecked after: finished checks are left alone.
  await rebuildAfter(service, clock, 2 * 60_000);
  await rebuildAfter(service, clock, 5 * 60_000);
  assert.equal(calls.details.length, 1);
  // Ten minutes on, it looks once more, for a re-run or a branch that fell behind.
  await rebuildAfter(service, clock, 3 * 60_000 + 1);
  await waitFor(() => calls.details.length >= 2);
  close();
  assert.equal(calls.details.length, 2);
});

test('checks still running are looked at again after 90 seconds, as before', async () => {
  const clock = { time: 3_000_000 };
  const { service, calls, close } = setup({ synced: false, now: () => clock.time, github: { checks: 'pending', head: 'aaa111' } });
  await service.getState();
  await rebuildAfter(service, clock, 91_000);
  await waitFor(() => calls.details.length >= 2);
  close();
  assert.equal(calls.details.length, 2);
});

test('a new commit on the PR gets its checks fetched at once, finished or not', async () => {
  const clock = { time: 4_000_000 };
  const remote = { checks: 'passing', head: 'aaa111' };
  const { service, calls, close } = setup({ synced: false, now: () => clock.time, github: remote });
  await service.getState();
  remote.head = 'bbb222';
  remote.checks = 'pending';
  // The branch lookup (every minute) brings the new commit; the next build (state is kept 3 s) fetches its checks,
  // seconds later, well inside the 10 minutes the old commit's finished checks were kept for.
  await rebuildAfter(service, clock, 61_000);
  await waitFor(() => calls.branchPrs.length >= 2);
  await rebuildAfter(service, clock, 4_000);
  await waitFor(() => calls.details.length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  const state = await service.getState();
  close();
  assert.equal(calls.details.length, 2);
  assert.equal(featWorktree(state).pr.checks.state, 'pending');
});
