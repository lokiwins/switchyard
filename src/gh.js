import { run } from './exec.js';
import { createGhUsage } from './gh-usage.js';
import { messageOf } from './errors.js';

/*
 * Every call switchyard makes to GitHub goes through gh(). When GitHub answers
 * with a rate limit, GitHub asks callers to stop for at least a minute, and for
 * longer each time it happens again; asking anyway can keep the limit in place.
 * So after one, gh() fails at once without asking GitHub until the wait is over.
 */
export const FIRST_PAUSE_MS = 60_000;
export const MAX_PAUSE_MS = 15 * 60_000;
// gh says "secondary rate limit" or "API rate limit exceeded".
const RATE_LIMITED = /rate limit/i;

const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const pausedError = (until) => new Error(`GitHub's rate limit: switchyard tries again at ${clockTime(until)}`);

/** A gh runner that holds back while GitHub has asked to slow down, and logs each call in `usage` (see gh-usage.js). */
export function createGh({ exec = (args) => run('gh', args), now = Date.now, usage = /** @type {{ record: (args: string[], call: { startedAt: number, ms: number, outcome: string }) => void } | null} */ (null) } = {}) {
  let pausedUntil = 0;
  let pauseMs = 0;
  const paused = () => now() < pausedUntil;

  return async function gh(args) {
    const startedAt = now();
    const log = (outcome) => usage?.record(args, { startedAt, ms: now() - startedAt, outcome });
    if (paused()) {
      log('held');
      throw pausedError(pausedUntil);
    }
    try {
      const output = await exec(args);
      log('ok');
      if (!paused()) pauseMs = 0;
      return output;
    } catch (error) {
      if (!RATE_LIMITED.test(messageOf(error))) {
        log('failed');
        throw error;
      }
      log('limited');
      // Calls that were already out when the limit hit add no further wait.
      if (!paused()) {
        pauseMs = Math.min(pauseMs ? pauseMs * 2 : FIRST_PAUSE_MS, MAX_PAUSE_MS);
        pausedUntil = now() + pauseMs;
      }
      throw pausedError(pausedUntil);
    }
  };
}

/** The log of the server's calls to GitHub, for GET /api/github/usage. */
export const ghUsage = createGhUsage();

/** The one gh runner the server shares, so a limit hit anywhere holds back every caller. */
export const gh = createGh({ usage: ghUsage });
