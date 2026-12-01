import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStatusTracker, staggerOf } from '../src/status-tracker.js';

const MAIN = '/w/app';
const FEAT = '/w/app-feat';
const OTHER = '/w/other';

const repos = [
  { mainPath: MAIN, worktrees: [{ path: MAIN }, { path: FEAT }] },
  { mainPath: OTHER, worktrees: [{ path: OTHER }] },
];
const allWorktrees = repos.flatMap((r) => r.worktrees);

/** A fake fs.watch: tests fire events at a watched root by hand. */
function fakeFs() {
  const watchers = new Map();
  const watch = (root, options, listener) => {
    if (root === '/w/missing') throw new Error('ENOENT');
    const handlers = {};
    const watcher = {
      closed: false,
      close() { this.closed = true; watchers.delete(root); },
      on(event, handler) { handlers[event] = handler; return this; },
      unref() {},
    };
    watchers.set(root, { watcher, listener, handlers, options });
    return watcher;
  };
  const fire = (root, filename) => watchers.get(root).listener('change', filename);
  const fail = (root) => watchers.get(root).handlers.error(new Error('watch died'));
  return { watch, watchers, fire, fail };
}

function setup({ recheckMs = 60_000, staggerOf: stagger, statusGate } = {}) {
  const fs = fakeFs();
  let time = 1000;
  const scanned = [];
  const refsRead = [];
  const tracker = createStatusTracker({
    watch: fs.watch,
    getBranchRefs: async (mainPath) => {
      refsRead.push(mainPath);
      return new Map([[`${mainPath}-branch`, { at: time }]]);
    },
    readGitFile: async (path) => {
      if (path === `${FEAT}/.git`) return `gitdir: ${MAIN}/.git/worktrees/app-feat\n`;
      throw new Error('EISDIR');
    },
    getStatuses: async (worktrees) => {
      scanned.push(...worktrees.map((w) => w.path));
      if (statusGate) await statusGate.promise;
      return worktrees.map((w) => ({ path: w.path, at: time }));
    },
    now: () => time,
    recheckMs,
    ...(stagger ? { staggerOf: stagger } : {}),
  });
  const scan = async () => {
    scanned.length = 0;
    await tracker.track(repos);
    const statuses = await tracker.statuses(allWorktrees);
    return { statuses, scanned: [...scanned] };
  };
  const readRefs = async () => {
    refsRead.length = 0;
    await tracker.track(repos);
    const refs = await tracker.branchRefs(repos);
    return { refs, read: [...refsRead] };
  };
  return { tracker, fs, scan, readRefs, scanned, advance: (ms) => { time += ms; } };
}

test('the first scan runs git status everywhere and watches each worktree', async () => {
  const { fs, scan } = setup();
  const { statuses, scanned } = await scan();
  assert.deepEqual(scanned, [MAIN, FEAT, OTHER]);
  assert.deepEqual(statuses.map((s) => s.path), [MAIN, FEAT, OTHER]);
  assert.deepEqual([...fs.watchers.keys()].sort(), [MAIN, FEAT, OTHER].sort());
  assert.equal(fs.watchers.get(MAIN).options.recursive, true);
});

test('worktrees with no file changes reuse their last status', async () => {
  const { scan, advance } = setup();
  const first = await scan();
  advance(5000);
  const second = await scan();
  assert.deepEqual(second.scanned, []);
  assert.deepEqual(second.statuses, first.statuses);
});

test('a file change rescans only the worktree it happened in', async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fire(FEAT, 'src/index.js');
  assert.deepEqual((await scan()).scanned, [FEAT]);
  assert.deepEqual((await scan()).scanned, []);
});

test("git data under the main checkout's .git is routed to the worktree it belongs to", async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fire(MAIN, '.git/worktrees/app-feat/index');
  assert.deepEqual((await scan()).scanned, [FEAT]);
  fs.fire(MAIN, '.git/index');
  assert.deepEqual((await scan()).scanned, [MAIN]);
});

test('a ref change rescans every worktree of that repo, since ahead/behind may move', async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fire(MAIN, '.git/refs/remotes/origin/feat');
  assert.deepEqual((await scan()).scanned, [MAIN, FEAT]);
  fs.fire(MAIN, '.git/packed-refs');
  assert.deepEqual((await scan()).scanned, [MAIN, FEAT]);
});

test('git writes that cannot change status, and watchman cookies, never trigger a rescan', async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fire(MAIN, '.git/objects/ab/cdef');
  fs.fire(MAIN, '.git/logs/HEAD');
  fs.fire(MAIN, '.git/worktrees/app-feat/index.lock');
  fs.fire(MAIN, '.git/worktrees/app-feat/logs/HEAD');
  fs.fire(MAIN, '.git/.watchman-cookie-host-1-2');
  fs.fire(MAIN, '.git/FETCH_HEAD');
  fs.fire(FEAT, '.watchman-cookie-host-1-3');
  assert.deepEqual((await scan()).scanned, []);
});

test('a change that lands while git status is running is picked up by the next scan', async () => {
  const fs = fakeFs();
  let time = 1000;
  const scanned = [];
  const tracker = createStatusTracker({
    watch: fs.watch,
    readGitFile: async () => { throw new Error('EISDIR'); },
    getStatuses: async (worktrees) => {
      scanned.push(...worktrees.map((w) => w.path));
      time += 10;
      fs.fire(OTHER, 'mid-scan.txt');
      return worktrees.map(() => ({}));
    },
    now: () => time,
  });
  const only = [{ mainPath: OTHER, worktrees: [{ path: OTHER }] }];
  await tracker.track(only);
  await tracker.statuses(only[0].worktrees);
  scanned.length = 0;
  await tracker.statuses(only[0].worktrees);
  assert.deepEqual(scanned, [OTHER]);
});

test('every worktree is rechecked once its status is older than the recheck interval', async () => {
  const { scan, advance } = setup({ recheckMs: 60_000 });
  await scan();
  advance(61_000);
  assert.deepEqual((await scan()).scanned, [MAIN, FEAT, OTHER]);
});

test('a watcher that fails is dropped, so its worktrees are scanned until it is re-created', async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fail(OTHER);
  assert.equal(fs.watchers.has(OTHER), false);
  assert.deepEqual((await scan()).scanned, [OTHER]);
  assert.equal(fs.watchers.has(OTHER), true);
});

test('a folder that cannot be watched is simply scanned every time', async () => {
  const fs = fakeFs();
  const scanned = [];
  const tracker = createStatusTracker({
    watch: fs.watch,
    readGitFile: async () => { throw new Error('ENOENT'); },
    getStatuses: async (worktrees) => { scanned.push(...worktrees.map((w) => w.path)); return worktrees.map(() => ({})); },
  });
  const missing = [{ mainPath: '/w/missing', worktrees: [{ path: '/w/missing' }] }];
  await tracker.track(missing);
  await tracker.statuses(missing[0].worktrees);
  await tracker.statuses(missing[0].worktrees);
  assert.deepEqual(scanned, ['/w/missing', '/w/missing']);
});

test('worktrees that disappear stop being watched', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  await tracker.track([repos[1]]);
  assert.deepEqual([...fs.watchers.keys()], [OTHER]);
});

test('an event without a file name rescans everything under that watcher', async () => {
  const { fs, scan } = setup();
  await scan();
  fs.fire(MAIN, null);
  assert.deepEqual((await scan()).scanned, [MAIN, FEAT]);
});

test('branchRefs: read for every repo the first time, then reused while nothing changes', async () => {
  const { readRefs, advance } = setup();
  const first = await readRefs();
  assert.deepEqual(first.read, [MAIN, OTHER]);
  assert.equal(first.refs.length, 2);
  assert.ok(first.refs[0] instanceof Map);
  advance(5000);
  const second = await readRefs();
  assert.deepEqual(second.read, []);
  assert.deepEqual(second.refs, first.refs);
});

test('branchRefs: a ref change (a commit, a new branch, packed refs, a fetch) reads that repo again, only', async () => {
  const { fs, readRefs } = setup();
  await readRefs();
  for (const file of ['.git/refs/heads/feat', '.git/packed-refs', '.git/refs/remotes/origin/feat']) {
    fs.fire(MAIN, file);
    assert.deepEqual((await readRefs()).read, [MAIN], file);
  }
  assert.deepEqual((await readRefs()).read, []);
});

test('branchRefs: edits, the index, HEAD and watchman cookies never read refs again', async () => {
  const { fs, readRefs } = setup();
  await readRefs();
  fs.fire(FEAT, 'src/index.js');
  fs.fire(MAIN, '.git/index');
  fs.fire(MAIN, '.git/worktrees/app-feat/HEAD');
  fs.fire(OTHER, '.watchman-cookie-x');
  assert.deepEqual((await readRefs()).read, []);
});

test('branchRefs: read again once older than the recheck interval', async () => {
  const { readRefs, advance } = setup({ recheckMs: 60_000 });
  await readRefs();
  advance(61_000);
  assert.deepEqual((await readRefs()).read, [MAIN, OTHER]);
});

test('branchRefs: an event without a file name, or a failed watcher, reads that repo again', async () => {
  const { fs, readRefs } = setup();
  await readRefs();
  fs.fire(OTHER, null);
  assert.deepEqual((await readRefs()).read, [OTHER]);
  fs.fail(MAIN);
  assert.deepEqual((await readRefs()).read, [MAIN]);
});

test('branchRefs: a repo whose .git cannot be watched is read every time', async () => {
  const fs = fakeFs();
  const read = [];
  const tracker = createStatusTracker({
    watch: fs.watch,
    readGitFile: async () => { throw new Error('ENOENT'); },
    getBranchRefs: async (path) => { read.push(path); return new Map(); },
  });
  const missing = [{ mainPath: '/w/missing', worktrees: [{ path: '/w/missing' }] }];
  await tracker.track(missing);
  await tracker.branchRefs(missing);
  await tracker.branchRefs(missing);
  assert.deepEqual(read, ['/w/missing', '/w/missing']);
});

test('branchRefs: a failed read gives no branches and is tried again next time', async () => {
  const fs = fakeFs();
  let fail = true;
  const read = [];
  const tracker = createStatusTracker({
    watch: fs.watch,
    readGitFile: async () => { throw new Error('EISDIR'); },
    getBranchRefs: async (path) => { read.push(path); if (fail) throw new Error('git failed'); return new Map([['main', {}]]); },
  });
  const one = [{ mainPath: OTHER, worktrees: [{ path: OTHER }] }];
  await tracker.track(one);
  assert.deepEqual(await tracker.branchRefs(one), [new Map()]);
  fail = false;
  assert.deepEqual(await tracker.branchRefs(one), [new Map([['main', {}]])]);
  assert.deepEqual(await tracker.branchRefs(one), [new Map([['main', {}]])]);
  assert.deepEqual(read, [OTHER, OTHER]);
});

test('branchRefs: a ref change while refs are being read is picked up next time', async () => {
  const fs = fakeFs();
  const read = [];
  let during = null;
  const tracker = createStatusTracker({
    watch: fs.watch,
    readGitFile: async () => { throw new Error('EISDIR'); },
    getBranchRefs: async (path) => { read.push(path); during?.(); return new Map(); },
  });
  const one = [{ mainPath: OTHER, worktrees: [{ path: OTHER }] }];
  await tracker.track(one);
  during = () => { during = null; fs.fire(OTHER, '.git/refs/heads/main'); };
  await tracker.branchRefs(one);
  await tracker.branchRefs(one);
  assert.deepEqual(read, [OTHER, OTHER]);
});

test('worktree lists: a HEAD change (a switch or checkout) in any worktree marks its repo, once', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  assert.deepEqual([...tracker.takeWorktreeListChanges()], []);
  fs.fire(MAIN, '.git/HEAD');
  assert.deepEqual([...tracker.takeWorktreeListChanges()], [MAIN]);
  assert.deepEqual([...tracker.takeWorktreeListChanges()], []);
  fs.fire(MAIN, '.git/worktrees/app-feat/HEAD');
  assert.deepEqual([...tracker.takeWorktreeListChanges()], [MAIN]);
});

test('worktree lists: a worktree added or removed marks its repo', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  for (const file of ['.git/worktrees/app-new', '.git/worktrees/app-new/gitdir', '.git/worktrees']) {
    fs.fire(MAIN, file);
    assert.deepEqual([...tracker.takeWorktreeListChanges()], [MAIN], file);
  }
});

test('worktree lists: commits, the index, refs, logs and edits do not', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  fs.fire(MAIN, '.git/index');
  fs.fire(MAIN, '.git/refs/heads/main');
  fs.fire(MAIN, '.git/packed-refs');
  fs.fire(MAIN, '.git/logs/HEAD');
  fs.fire(MAIN, '.git/ORIG_HEAD');
  fs.fire(MAIN, '.git/worktrees/app-feat/index');
  fs.fire(FEAT, 'src/index.js');
  assert.deepEqual([...tracker.takeWorktreeListChanges()], []);
});

test('worktree lists: an event without a file name, or a failed watcher, marks that repo', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  fs.fire(OTHER, null);
  assert.deepEqual([...tracker.takeWorktreeListChanges()], [OTHER]);
  fs.fail(MAIN);
  assert.deepEqual([...tracker.takeWorktreeListChanges()], [MAIN]);
});

test('worktree lists: a config change (say, a new origin URL) marks its repo', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  fs.fire(MAIN, '.git/config');
  assert.deepEqual([...tracker.takeWorktreeListChanges()], [MAIN]);
});

test('onRefsChanged hears a repo\'s commits (its refs, a worktree\'s HEAD), not edits or the index', async () => {
  const { fs, tracker, scan } = setup();
  const heard = [];
  tracker.onRefsChanged((mainPath) => heard.push(mainPath));
  await scan();
  for (const file of ['.git/refs/heads/feat', '.git/packed-refs', '.git/HEAD', '.git/worktrees/app-feat/HEAD']) {
    heard.length = 0;
    fs.fire(MAIN, file);
    assert.deepEqual(heard, [MAIN], file);
  }
  heard.length = 0;
  for (const file of ['.git/index', '.git/worktrees/app-feat/index', 'src/app.js', '.git/objects/ab/cdef', '.git/logs/HEAD']) fs.fire(MAIN, file);
  assert.deepEqual(heard, []);
});

test('changeMark: steady while nothing changes in a worktree, moves on a change there (or a ref change in its repo), null when unwatched', async () => {
  const { tracker, fs, scan } = setup();
  await scan();
  const before = tracker.changeMark(FEAT);
  assert.notEqual(before, null);
  assert.equal(tracker.changeMark(FEAT), before);

  fs.fire(MAIN, 'src/other.js');
  assert.equal(tracker.changeMark(FEAT), before, 'a change in another worktree');
  fs.fire(FEAT, 'src/index.js');
  const edited = tracker.changeMark(FEAT);
  assert.notEqual(edited, before);

  fs.fire(MAIN, '.git/refs/heads/main');
  assert.notEqual(tracker.changeMark(FEAT), edited, 'a ref change touches every worktree of the repo');

  assert.equal(tracker.changeMark('/w/unknown'), null, 'not a worktree it watches');
  fs.fail(OTHER);
  assert.equal(tracker.changeMark(OTHER), null, 'its watcher died, so a change could go unseen');
});

const gate = () => {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
};

test('looks that come while a scan runs share it: each worktree gets one git status', async () => {
  const statusGate = gate();
  const { tracker, scanned } = setup({ statusGate });
  await tracker.track(repos);
  const looks = [tracker.statuses(allWorktrees), tracker.statuses(allWorktrees), tracker.statuses([{ path: FEAT }])];
  statusGate.open();
  const [a, b, feat] = await Promise.all(looks);
  assert.deepEqual(scanned.sort(), [MAIN, FEAT, OTHER]);
  assert.deepEqual(b, a);
  assert.deepEqual(a.map((s) => s.path), [MAIN, FEAT, OTHER]);
  assert.deepEqual(feat.map((s) => s.path), [FEAT]);
});

test('a look sharing a running scan still scans the worktrees that scan does not cover', async () => {
  const statusGate = gate();
  const { tracker, scanned } = setup({ statusGate });
  await tracker.track(repos);
  const looks = [tracker.statuses([{ path: MAIN }]), tracker.statuses(allWorktrees)];
  statusGate.open();
  const [, all] = await Promise.all(looks);
  assert.deepEqual(scanned.sort(), [MAIN, FEAT, OTHER], 'MAIN once');
  assert.deepEqual(all.map((s) => s.path), [MAIN, FEAT, OTHER]);
});

test('rechecks are spread over the interval: each worktree has its own point between half of it and all of it', async () => {
  const stagger = { [MAIN]: 0, [FEAT]: 0.5, [OTHER]: 0.99 };
  const { scan, advance } = setup({ recheckMs: 60_000, staggerOf: (path) => stagger[path] });
  await scan();
  advance(31_000);
  assert.deepEqual((await scan()).scanned, [OTHER], 'its point is about half the interval');
  advance(15_000);
  assert.deepEqual((await scan()).scanned, [FEAT], 'three quarters');
  advance(15_000);
  assert.deepEqual((await scan()).scanned, [MAIN], 'the whole interval: never later than before');
});

test('each worktree\'s point in the interval is fixed, and they differ', () => {
  const paths = ['/w/a', '/w/b', '/w/c', '/w/app-feat'];
  const points = paths.map(staggerOf);
  assert.deepEqual(points, paths.map(staggerOf));
  assert.ok(points.every((p) => p >= 0 && p < 1));
  assert.equal(new Set(points).size, points.length);
});
