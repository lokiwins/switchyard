/*
 * switchyard's log: one line per event on stderr, each with when and what,
 *
 *   2026-12-01T18:02:03.120Z [switchyard] refreshing PRs: gh exited with 1
 *
 * `warn` is for a failure switchyard expected might happen and carries on from
 * (GitHub unreachable, a file it couldn't write): the message alone. `fault` is
 * for one it didn't expect (a bug): the whole stack. The same failure again
 * within REPEAT_MS isn't written again (a poll that keeps failing would fill
 * the log); the next time it is, it says how many were left out. `info` notes
 * something it did on its own, every time.
 */

import { messageOf } from './errors.js';

// How long the same failure stays quiet after it's written.
const REPEAT_MS = 10 * 60_000;
// Past this many different failures remembered, the stale ones are forgotten.
const MAX_REMEMBERED = 200;

export function createLogger({ write = (text) => process.stderr.write(text), now = Date.now, repeatMs = REPEAT_MS } = {}) {
  // `${what}\n${message}` -> { at: when it was last written, left: how many since were left out }
  const recent = new Map();

  function forgetStale(time) {
    if (recent.size < MAX_REMEMBERED) return;
    for (const [key, seen] of recent) if (time - seen.at >= repeatMs) recent.delete(key);
  }

  function emit(what, error, detail) {
    const time = now();
    const message = messageOf(error);
    const key = `${what}\n${message}`;
    const seen = recent.get(key);
    if (seen && time - seen.at < repeatMs) {
      seen.left += 1;
      return;
    }
    forgetStale(time);
    recent.set(key, { at: time, left: 0 });
    const more = seen?.left ? ` (and ${seen.left} more like it since ${new Date(seen.at).toISOString()})` : '';
    write(`${new Date(time).toISOString()} [switchyard] ${what}: ${detail}${more}\n`);
  }

  return {
    /** A failure switchyard carries on from: `what` it was doing, and the error's message. */
    warn: (what, error) => emit(what, error, messageOf(error)),
    /** A failure it didn't expect: `what` it was doing, and the error's whole stack. */
    fault: (what, error) => emit(what, error, error instanceof Error ? (error.stack ?? error.message) : String(error)),
    /** Something switchyard did on its own that you'd want to find later (a folder moved, git entries pruned). */
    info: (text) => write(`${new Date(now()).toISOString()} [switchyard] ${text}\n`),
  };
}

/** The log every module writes to. */
export const log = createLogger();
