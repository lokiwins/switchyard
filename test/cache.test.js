import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSwrCache } from '../src/cache.js';

function fakeClock(start = 0) {
  let time = start;
  return { now: () => time, advance: (ms) => { time += ms; } };
}

test('returns the cached value while fresh and dedupes concurrent loads', async () => {
  const cache = createSwrCache({ now: fakeClock().now });
  let calls = 0;
  const load = async () => ++calls;

  const [a, b] = await Promise.all([cache.get('k', 1000, load), cache.get('k', 1000, load)]);

  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await cache.get('k', 1000, load), 1);
  assert.equal(calls, 1);
});

test('serves stale values immediately and refreshes in the background', async () => {
  const clock = fakeClock();
  const cache = createSwrCache({ now: clock.now });
  let calls = 0;
  const load = async () => ++calls;

  await cache.get('k', 1000, load);
  clock.advance(1001);

  assert.equal(await cache.get('k', 1000, load), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await cache.get('k', 1000, load), 2);
});

test('keeps the last good value when a refresh fails and records the error', async () => {
  const cache = createSwrCache({ now: fakeClock().now });
  await cache.get('k', 1000, async () => 'good');

  const value = await cache.get('k', 1000, async () => { throw new Error('boom'); }, { force: true });

  assert.equal(value, 'good');
  assert.equal(cache.lastError('k').message, 'boom');
});

test('propagates the error when there is no previous value', async () => {
  const cache = createSwrCache();
  await assert.rejects(cache.get('k', 1000, async () => { throw new Error('first'); }), /first/);
});

test('peek returns the cached value without loading or refreshing it', async () => {
  const clock = fakeClock();
  const cache = createSwrCache({ now: clock.now });
  assert.equal(cache.peek('k'), undefined);
  let calls = 0;
  await cache.get('k', 1000, async () => ++calls);
  clock.advance(5000);
  assert.equal(cache.peek('k'), 1);
  assert.equal(calls, 1);
});

test('reload waits out a load already under way, since it may predate a change, then loads again', async () => {
  const cache = createSwrCache();
  let release;
  const first = cache.get('k', 1000, () => new Promise((resolve) => { release = () => resolve('before'); }));
  const reloaded = cache.reload('k', async () => 'after');
  release();
  assert.equal(await first, 'before');
  assert.equal(await reloaded, 'after');
  assert.equal(cache.peek('k'), 'after');
});

test('a failed refresh that serves the last value is logged, since its caller never hears of it', async () => {
  const cache = createSwrCache({ now: fakeClock().now });
  await cache.get('pr-lists', 1000, async () => 'good');
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => { written.push(String(text)); return true; };
  try {
    await cache.get('pr-lists', 1000, async () => { throw new Error('gh exited with 1'); }, { force: true });
  } finally {
    process.stderr.write = write;
  }
  assert.equal(written.length, 1);
  assert.match(written[0], /\[switchyard\] refreshing pr-lists: gh exited with 1\n$/);
});

test('a failed first load is thrown to its caller, not logged here', async () => {
  const cache = createSwrCache({ now: fakeClock().now });
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => { written.push(String(text)); return true; };
  try {
    await assert.rejects(cache.get('first', 1000, async () => { throw new Error('offline'); }), /offline/);
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(written, []);
});

test('a key nobody has asked for in an hour is forgotten, so keys for things long gone (a merged PR) do not pile up', async () => {
  const clock = fakeClock();
  const cache = createSwrCache({ now: clock.now });
  await cache.get('checks:acme/shop#1', 1000, async () => 'merged PR');
  await cache.get('state', 1000, async () => 'board');
  for (let minute = 0; minute < 61; minute += 1) {
    clock.advance(60_000);
    await cache.get('state', 10 * 60_000, async () => 'board');
  }
  assert.equal(cache.peek('checks:acme/shop#1'), undefined);
  assert.equal(cache.peek('state'), 'board');
});
