import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGh } from '../src/gh.js';
import { USAGE_KEPT_MS, callKind, createGhUsage } from '../src/gh-usage.js';

const LIMITED = 'HTTP 403: You have exceeded a secondary rate limit.';

function setup() {
  let t = 1_000_000;
  const usage = createGhUsage({ now: () => t });
  // Each answer: [ms it takes, output or Error].
  const answers = [];
  const exec = async () => {
    const [ms, answer] = answers.shift() ?? [0, 'ok'];
    t += ms;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const gh = createGh({ exec, now: () => t, usage });
  return { gh, usage, answers, advance: (ms) => { t += ms; } };
}

test('a call is named by what it asks and which of GitHub\'s APIs answers it', () => {
  assert.deepEqual(callKind(['search', 'prs', '--author=@me', '--json', 'number']), { kind: 'search prs', api: 'search' });
  assert.deepEqual(callKind(['search', 'issues', '--assignee=@me']), { kind: 'search issues', api: 'search' });
  assert.deepEqual(callKind(['pr', 'view', '7', '--json', 'number,statusCheckRollup,mergeStateStatus']), { kind: 'pr view +checks', api: 'graphql' });
  assert.deepEqual(callKind(['pr', 'view', '7', '--json', 'state']), { kind: 'pr view', api: 'graphql' });
  assert.deepEqual(callKind(['api', 'graphql', '-f', 'query=…']), { kind: 'api graphql', api: 'graphql' });
  assert.deepEqual(callKind(['api', 'user', '--jq', '.login']), { kind: 'api user', api: 'rest' });
  assert.deepEqual(callKind(['api', '--method', 'POST', 'repos/a/b/pulls/1/requested_reviewers']), { kind: 'api POST repos/…/requested_reviewers', api: 'rest' });
  assert.deepEqual(callKind(['issue', 'close', '3', '--repo', 'a/b']), { kind: 'issue close', api: 'graphql' });
});

test('the summary adds up each kind of call: how many, how long, failures and rate limits', async () => {
  const { gh, usage, answers } = setup();
  answers.push([400, 'ok'], [600, 'ok'], [100, new Error('HTTP 502')], [50, new Error(LIMITED)]);
  await gh(['pr', 'view', '1', '--json', 'statusCheckRollup']);
  await gh(['pr', 'view', '2', '--json', 'statusCheckRollup']);
  await gh(['search', 'prs', '--author=@me']).catch(() => {});
  await gh(['search', 'prs', '--author=@me']).catch(() => {});
  await gh(['search', 'prs', '--author=@me']).catch(() => {});

  const summary = usage.summary();
  assert.equal(summary.calls, 4);
  assert.equal(summary.rateLimited, 1);
  assert.equal(summary.heldBack, 1, 'the call made while paused never reached GitHub');
  assert.deepEqual(summary.byKind[0], { kind: 'pr view +checks', api: 'graphql', calls: 2, failed: 0, totalMs: 1000, averageMs: 500, slowestMs: 600 });
  assert.deepEqual(summary.byKind[1], { kind: 'search prs', api: 'search', calls: 2, failed: 2, totalMs: 150, averageMs: 75, slowestMs: 100 });
});

test('the summary finds the busiest minute for each API, against GitHub\'s 60s of GraphQL time a minute', async () => {
  const { gh, usage, answers, advance } = setup();
  answers.push([2000, 'ok'], [3000, 'ok']);
  await gh(['api', 'graphql']);
  await gh(['pr', 'view', '1']);
  advance(60_000);
  answers.push([1000, 'ok'], [700, 'ok']);
  await gh(['pr', 'view', '1']);
  await gh(['search', 'prs']);

  const { busiestMinute } = usage.summary();
  assert.equal(busiestMinute.graphql.ms, 5000);
  assert.equal(busiestMinute.search.ms, 700);
  assert.equal(busiestMinute.rest, null);
});

test('calls older than a day drop out of the summary', async () => {
  const { gh, usage, answers, advance } = setup();
  answers.push([10, 'ok']);
  await gh(['pr', 'view', '1']);
  advance(USAGE_KEPT_MS);
  answers.push([20, 'ok']);
  await gh(['search', 'prs']);

  const summary = usage.summary();
  assert.equal(summary.calls, 1);
  assert.deepEqual(summary.byKind.map((k) => k.kind), ['search prs']);
});
