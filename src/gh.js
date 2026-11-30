import { run } from './exec.js';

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

/** A gh runner that holds back while GitHub has asked to slow down. */
export function createGh({ exec = (args) => run('gh', args), now = Date.now } = {}) {
  let pausedUntil = 0;
  let pauseMs = 0;
  const paused = () => now() < pausedUntil;

  return async function gh(args) {
    if (paused()) throw pausedError(pausedUntil);
    try {
      const output = await exec(args);
      if (!paused()) pauseMs = 0;
      return output;
    } catch (error) {
      if (!RATE_LIMITED.test(error.message)) throw error;
      // Calls that were already out when the limit hit add no further wait.
      if (!paused()) {
        pauseMs = Math.min(pauseMs ? pauseMs * 2 : FIRST_PAUSE_MS, MAX_PAUSE_MS);
        pausedUntil = now() + pauseMs;
      }
      throw pausedError(pausedUntil);
    }
  };
}

/** The one gh runner the server shares, so a limit hit anywhere holds back every caller. */
export const gh = createGh();
