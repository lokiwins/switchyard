import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeyedQueue } from '../src/keyed-queue.js';

/** Work that records how many run at once, and finishes when told. */
function tracker() {
  let running = 0;
  const seen = { most: 0, order: [] };
  const work = (name, { fail = false } = {}) => async () => {
    running += 1;
    seen.most = Math.max(seen.most, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    seen.order.push(name);
    if (fail) throw new Error(`${name} failed`);
    return name;
  };
  return { seen, work };
}

test('work under one key runs one after another, in the order asked, each getting its own result', async () => {
  const queue = createKeyedQueue();
  const { seen, work } = tracker();
  assert.deepEqual(await Promise.all(['a', 'b', 'c'].map((name) => queue('repo', work(name)))), ['a', 'b', 'c']);
  assert.equal(seen.most, 1);
  assert.deepEqual(seen.order, ['a', 'b', 'c']);
});

test('work under different keys runs side by side', async () => {
  const queue = createKeyedQueue();
  const { seen, work } = tracker();
  await Promise.all([queue('one', work('a')), queue('two', work('b'))]);
  assert.equal(seen.most, 2);
});

test('a failure is its own caller\'s, and the next in line still runs', async () => {
  const queue = createKeyedQueue();
  const { work } = tracker();
  const [first, second] = await Promise.allSettled([queue('repo', work('a', { fail: true })), queue('repo', work('b'))]);
  assert.equal(first.status, 'rejected');
  assert.deepEqual(second, { status: 'fulfilled', value: 'b' });
});
