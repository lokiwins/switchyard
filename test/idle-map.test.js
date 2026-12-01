import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdleMap } from '../src/idle-map.js';

function clock() {
  let time = 0;
  return { now: () => time, advance: (ms) => { time += ms; } };
}

test('an entry nobody has asked for in idleMs is forgotten; one in use stays', () => {
  const c = clock();
  const map = createIdleMap({ idleMs: 1000, now: c.now });
  map.set('used', 1);
  map.set('left', 2);
  for (let i = 0; i < 4; i += 1) {
    c.advance(400);
    assert.equal(map.get('used'), 1);
  }
  assert.equal(map.get('left'), undefined);
  assert.equal(map.has('used'), true);
  assert.equal(map.size, 1);
});

test('setting an entry again counts as using it', () => {
  const c = clock();
  const map = createIdleMap({ idleMs: 1000, now: c.now });
  map.set('k', 1);
  c.advance(900);
  map.set('k', 2);
  c.advance(900);
  assert.equal(map.get('k'), 2);
});

test('the forgetting happens as the map is used, so an idle one holds what it had until then', () => {
  const c = clock();
  const map = createIdleMap({ idleMs: 1000, now: c.now });
  for (let i = 0; i < 100; i += 1) map.set(`old-${i}`, i);
  c.advance(5000);
  assert.equal(map.size, 100);
  map.set('new', 1);
  assert.equal(map.size, 1);
});

test('delete removes an entry at once', () => {
  const map = createIdleMap({ idleMs: 1000, now: () => 0 });
  map.set('k', 1);
  map.delete('k');
  assert.equal(map.get('k'), undefined);
  assert.equal(map.size, 0);
});
