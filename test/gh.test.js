import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIRST_PAUSE_MS, MAX_PAUSE_MS, createGh } from '../src/gh.js';

const LIMITED = 'gh search prs failed: HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.';

function setup(answers) {
  let t = 1_000_000;
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    const answer = answers.shift() ?? 'ok';
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const gh = createGh({ exec, now: () => t });
  return { gh, calls, advance: (ms) => { t += ms; } };
}

test('gh passes its output through', async () => {
  const { gh, calls } = setup(['out']);
  assert.equal(await gh(['api', 'user']), 'out');
  assert.deepEqual(calls, [['api', 'user']]);
});

test('after a rate limit, gh asks GitHub nothing for a minute and says when it will', async () => {
  const { gh, calls, advance } = setup([new Error(LIMITED)]);
  await assert.rejects(gh(['search', 'prs']), /rate limit.*tries again at/i);

  advance(FIRST_PAUSE_MS - 1);
  await assert.rejects(gh(['pr', 'view', '1']), /rate limit.*tries again at/i);
  assert.equal(calls.length, 1);

  advance(1);
  assert.equal(await gh(['pr', 'view', '1']), 'ok');
  assert.equal(calls.length, 2);
});

test('a rate limit again doubles the wait, up to its cap; an answer resets it', async () => {
  const limits = Array.from({ length: 6 }, () => new Error(LIMITED));
  const { gh, calls, advance } = setup([...limits, 'ok', new Error(LIMITED)]);
  const waits = [];
  for (let wait = FIRST_PAUSE_MS; calls.length < 6; wait = Math.min(wait * 2, MAX_PAUSE_MS)) {
    await assert.rejects(gh(['search', 'prs']));
    waits.push(wait);
    advance(wait - 1);
    await assert.rejects(gh(['search', 'prs']));
    advance(1);
  }
  assert.equal(calls.length, 6);
  assert.deepEqual(waits.slice(-2), [MAX_PAUSE_MS, MAX_PAUSE_MS]);

  assert.equal(await gh(['search', 'prs']), 'ok');
  await assert.rejects(gh(['search', 'prs']));
  advance(FIRST_PAUSE_MS);
  assert.equal(await gh(['search', 'prs']), 'ok');
});

test('calls already out when GitHub says slow down add one pause, not one each', async () => {
  let t = 0;
  const pending = [];
  const exec = () => new Promise((resolve, reject) => pending.push(reject));
  const gh = createGh({ exec, now: () => t });
  const out = [gh(['a']), gh(['b']), gh(['c'])].map((p) => p.catch((error) => error));
  pending.forEach((reject) => reject(new Error(LIMITED)));
  await Promise.all(out);

  t = FIRST_PAUSE_MS;
  const next = gh(['d']);
  assert.equal(pending.length, 4, 'one minute later it asks again');
  pending[3](new Error('HTTP 502'));
  await assert.rejects(next, /HTTP 502/);
});

test('other failures pass through and pause nothing', async () => {
  const { gh, calls } = setup([new Error('gh pr view 9 failed: HTTP 404: Not Found')]);
  await assert.rejects(gh(['pr', 'view', '9']), /HTTP 404: Not Found/);
  assert.equal(await gh(['pr', 'view', '9']), 'ok');
  assert.equal(calls.length, 2);
});
