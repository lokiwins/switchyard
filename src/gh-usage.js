/*
 * A day's log of the calls switchyard makes to GitHub through gh (see gh.js),
 * to find what costs the most against GitHub's rate limits. GitHub's secondary
 * limits count requests and server time per minute (at most 60s of GraphQL time
 * a minute), and how long a call takes is GitHub's own suggested estimate of its
 * server time; here it also includes starting gh, so it errs high.
 */
export const USAGE_KEPT_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;
// A safety cap on what's kept, far above a day of switchyard's calls.
const MAX_KEPT = 50_000;
// gh api flags that take a value, so that value isn't read as the endpoint.
const VALUE_FLAGS = new Set(['--method', '-X', '-f', '-F', '--field', '--raw-field', '--jq', '-q', '-H', '--header', '--input', '-t', '--template', '--cache']);

function apiEndpoint(args) {
  let method = 'GET';
  /** @type {string | null} */
  let path = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--method' || args[i] === '-X') method = args[i + 1] ?? method;
    if (VALUE_FLAGS.has(args[i])) i += 1;
    else if (!args[i].startsWith('-') && path === null) path = args[i];
  }
  const parts = (path ?? '?').split('/');
  const shortPath = parts.length > 2 ? `${parts[0]}/…/${parts.at(-1)}` : path;
  return method === 'GET' ? shortPath : `${method} ${shortPath}`;
}

/** What a gh call asks, and which API answers it: gh's pr and issue commands use GraphQL. */
export function callKind(args) {
  const [command, sub] = args;
  if (command === 'search') return { kind: `search ${sub}`, api: 'search' };
  if (command === 'api') {
    const endpoint = apiEndpoint(args.slice(1));
    return { kind: `api ${endpoint}`, api: endpoint === 'graphql' ? 'graphql' : 'rest' };
  }
  const checks = args.some((arg) => arg.includes('statusCheckRollup'));
  return { kind: `${command} ${sub}${checks ? ' +checks' : ''}`, api: 'graphql' };
}

function byKind(calls) {
  const groups = new Map();
  for (const call of calls) {
    const group = groups.get(call.kind) ?? { kind: call.kind, api: call.api, calls: 0, failed: 0, totalMs: 0, slowestMs: 0 };
    groups.set(call.kind, {
      ...group,
      calls: group.calls + 1,
      failed: group.failed + (call.outcome === 'ok' ? 0 : 1),
      totalMs: group.totalMs + call.ms,
      slowestMs: Math.max(group.slowestMs, call.ms),
    });
  }
  return [...groups.values()]
    .map(({ slowestMs, ...group }) => ({ ...group, averageMs: Math.round(group.totalMs / group.calls), slowestMs }))
    .sort((a, b) => b.totalMs - a.totalMs);
}

/** The minute whose calls to `api` took longest in all. */
function busiest(calls, api) {
  const minutes = new Map();
  for (const call of calls.filter((c) => c.api === api)) {
    const minute = Math.floor(call.startedAt / MINUTE_MS) * MINUTE_MS;
    minutes.set(minute, (minutes.get(minute) ?? 0) + call.ms);
  }
  const [top] = [...minutes].sort((a, b) => b[1] - a[1]);
  return top ? { at: new Date(top[0]).toISOString(), ms: top[1] } : null;
}

export function createGhUsage({ now = Date.now } = {}) {
  let calls = [];

  const recent = () => calls.filter((call) => now() - call.startedAt < USAGE_KEPT_MS);

  /** `outcome`: ok, failed, limited (GitHub's rate limit answered) or held (not sent: paused for one). */
  function record(args, { startedAt, ms, outcome }) {
    calls = [...recent(), { ...callKind(args), startedAt, ms, outcome }].slice(-MAX_KEPT);
  }

  function summary() {
    calls = recent();
    const sent = calls.filter((call) => call.outcome !== 'held');
    return {
      since: calls.length ? new Date(calls[0].startedAt).toISOString() : null,
      calls: sent.length,
      rateLimited: sent.filter((call) => call.outcome === 'limited').length,
      heldBack: calls.length - sent.length,
      busiestMinute: { graphql: busiest(sent, 'graphql'), search: busiest(sent, 'search'), rest: busiest(sent, 'rest') },
      byKind: byKind(sent),
    };
  }

  return { record, summary };
}
