import { ActionError } from './errors.js';

/*
 * A lead waiting on its workers (wait_for_workers, see lead-tools.js):
 * instead of asking for their states over and over, it asks once and is
 * answered when one moves. switchyard tells it when anything may have
 * changed (a session starting, ending or finishing a turn, a prompt, a
 * subtask closing, a check finishing); each time, the workers are read again
 * and compared with what the lead last saw of them (see baselineFor). A session counting as stuck happens with no
 * change to tell, so the wait also wakes when the next one is due.
 */

/** How long a lead may wait: by default, and at most (MCP clients give up on calls much longer), and how many waits one lead may have open. */
export const WAIT = Object.freeze({ defaultSeconds: 240, maxSeconds: 600, perLead: 4 });

/**
 * @typedef {{ id: string, state: string, worktrees?: { checks?: { name: string, state: string }[] }[] }} WorkerLike
 * @typedef {{ workers: WorkerLike[], nextStuckAt: number | null }} WorkersNow
 */

/** A worker's checks and their states, as one string to compare. */
export const checksOf = (worker) => JSON.stringify((worker.worktrees ?? []).map((w) => (w.checks ?? []).map((c) => [c.name, c.state])));

/**
 * The ids of the workers whose state isn't the one in `baseline`, or whose checks have moved; a worker not in it counts as moved.
 * @param {WorkerLike[]} workers
 * @param {Map<string, { state: string, checks: string }>} baseline
 */
const movedIn = (workers, baseline) => workers
  .filter((w) => baseline.get(w.id)?.state !== w.state || baseline.get(w.id)?.checks !== checksOf(w))
  .map((w) => w.id);

/**
 * Wait until a worker's state differs from what the lead knew, or the time runs out.
 * @param {{ read: () => Promise<WorkersNow>, watchChanges: (listener: () => void) => () => void,
 *   baselineFor?: (worker: WorkerLike) => { state: string, checks: string }, timeoutMs: number, signal?: AbortSignal | undefined }} options
 *   `read` gives the workers now; `baselineFor` what the lead last saw of a worker (by default: as it is now).
 * @returns {Promise<{ workers: WorkerLike[], changed: string[], timedOut: boolean }>}
 */
export async function waitForChange({
  read, watchChanges, baselineFor = (w) => ({ state: w.state, checks: checksOf(w) }), timeoutMs, signal,
}) {
  if (signal?.aborted) throw cancelled();
  const first = await read();
  const baseline = new Map(first.workers.map((w) => [w.id, baselineFor(w)]));
  const moved = movedIn(first.workers, baseline);
  if (moved.length > 0) return { workers: first.workers, changed: moved, timedOut: false };
  return new Promise((resolve, reject) => {
    const wait = createWait({ read, baseline, resolve, reject });
    wait.armStuck(first.nextStuckAt);
    wait.listen({ watchChanges, timeoutMs, signal });
  });
}

const cancelled = () => new ActionError(499, 'The wait was cancelled');

/** One wait's moving parts: re-reading on a change (one read at a time), the stuck and time-out timers, and finishing once. */
function createWait({ read, baseline, resolve, reject }) {
  let done = false;
  let reading = false;
  let again = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let stuckTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadline;
  const cleanups = [];

  function finish(error, value) {
    if (done) return;
    done = true;
    clearTimeout(stuckTimer);
    clearTimeout(deadline);
    cleanups.forEach((cleanup) => cleanup());
    if (error) reject(error);
    else resolve(value);
  }

  function armStuck(at) {
    clearTimeout(stuckTimer);
    if (at !== null) stuckTimer = setTimeout(check, Math.max(0, at - Date.now()) + 1);
  }

  /** Read the workers again; answer if one moved. A change during a read reads again after it. */
  async function check() {
    if (done) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const now = await read();
        if (done) return;
        const moved = movedIn(now.workers, baseline);
        if (moved.length > 0) return finish(null, { workers: now.workers, changed: moved, timedOut: false });
        armStuck(now.nextStuckAt);
      } while (again);
    } catch (error) {
      finish(error);
    } finally {
      reading = false;
    }
  }

  function timeOut() {
    read().then((now) => finish(null, { workers: now.workers, changed: [], timedOut: true }), (error) => finish(error));
  }

  function listen({ watchChanges, timeoutMs, signal }) {
    cleanups.push(watchChanges(check));
    deadline = setTimeout(timeOut, timeoutMs);
    if (signal) {
      const onAbort = () => finish(cancelled());
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
      if (signal.aborted) onAbort();
    }
  }

  return { armStuck, listen };
}
