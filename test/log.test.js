import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../src/log.js';

function logger() {
  const lines = [];
  let time = Date.parse('2026-12-01T18:00:00.000Z');
  const log = createLogger({ write: (text) => lines.push(text), now: () => time, repeatMs: 60_000 });
  return { log, lines, advance: (ms) => { time += ms; } };
}

test('a warning is one line: when, switchyard, what it was doing, and the message', () => {
  const { log, lines } = logger();
  log.warn('refreshing PRs', new Error('gh exited with 1'));
  assert.deepEqual(lines, ['2026-12-01T18:00:00.000Z [switchyard] refreshing PRs: gh exited with 1\n']);
});

test('a fault carries the stack; a thrown non-Error is written as it is', () => {
  const { log, lines } = logger();
  const error = new TypeError('cannot read x');
  log.fault('building the Tasks page', error);
  log.fault('reading a hook', 'just a string');
  assert.ok(lines[0].includes(error.stack));
  assert.match(lines[1], /\[switchyard\] reading a hook: just a string\n$/);
});

test('the same failure again soon is left out, then counted the next time it is written', () => {
  const { log, lines, advance } = logger();
  log.warn('refreshing PRs', new Error('offline'));
  advance(10_000);
  log.warn('refreshing PRs', new Error('offline'));
  advance(10_000);
  log.warn('refreshing PRs', new Error('offline'));
  assert.equal(lines.length, 1);
  advance(60_000);
  log.warn('refreshing PRs', new Error('offline'));
  assert.equal(lines.length, 2);
  assert.match(lines[1], /refreshing PRs: offline \(and 2 more like it since 2026-12-01T18:00:00\.000Z\)\n$/);
});

test('a different failure, or the same one from somewhere else, is written at once', () => {
  const { log, lines } = logger();
  log.warn('refreshing PRs', new Error('offline'));
  log.warn('refreshing PRs', new Error('rate limited'));
  log.warn('loading ClickUp tasks', new Error('offline'));
  assert.equal(lines.length, 3);
});

test('it remembers at most a couple of hundred failures, forgetting the stale ones', () => {
  const { log, lines, advance } = logger();
  for (let i = 0; i < 250; i += 1) log.warn('job', new Error(`failure ${i}`));
  advance(60_000);
  log.warn('job', new Error('one more'));
  // An old one, forgotten, is written again as new (no count of left-out ones).
  log.warn('job', new Error('failure 0'));
  assert.equal(lines.length, 252);
  assert.doesNotMatch(lines.at(-1), /more like it/);
});
