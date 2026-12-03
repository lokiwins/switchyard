import { ActionError } from './errors.js';

/*
 * Settings › Agents › "Most agents running at once": before switchyard starts
 * an agent (New task, Start, a lead and its workers, Review, Resume), it
 * counts the ones running and refuses, saying why, when that's the limit.
 * 0 is no limit.
 */

/**
 * @param {{ maxRunning: () => number, countRunning: () => Promise<number> }} deps `maxRunning()` is read
 *   each time, so a saved change applies to the next start; `countRunning()` counts running agents and
 *   ones on their way.
 */
export function createAgentLimit({ maxRunning, countRunning }) {
  return {
    /** Resolves when another agent may start; a 409 saying how many run when not. */
    async check() {
      const max = maxRunning();
      if (!max) return;
      const running = await countRunning();
      if (running < max) return;
      const are = running === 1 ? '1 agent is' : `${running} agents are`;
      throw new ActionError(409, `${are} running, and Settings › Agents allows ${max} at once; end one to start another`);
    },
  };
}

/**
 * How many agents run: live sessions, starts still on their way, and leads with no session (Pydantic AI, see
 * lead-windows.js). A lead just started is both on its way and in its window, so each window is counted once.
 * @param {{ liveSessions: object[], starts: { place: string, state: string }[], leads: string[] }} running
 *   `starts` from task-starts.js; `leads` the windows ("switchyard:<name>") of the leads running.
 */
export function countAgents({ liveSessions, starts, leads }) {
  const starting = starts.filter((start) => start.state !== 'exited').map((start) => start.place);
  return liveSessions.length + new Set([...starting, ...leads]).size;
}
