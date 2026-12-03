import { TASK_ID } from './task-hub.js';
import { TASK_SESSION } from './task-session.js';
import { isShell } from './task-starts.js';

/*
 * The windows switchyard runs a lead in that has no session it can read (a
 * Pydantic AI lead, see pydantic-lead.js). Each is tagged with its task's id,
 * a tmux window option, when it opens, so it's found again from tmux alone,
 * after a switchyard restart too: to count it toward Most agents running at
 * once, to show on its task whether it still runs, and to start it again in
 * place of its window once it has ended.
 */

export const LEAD_TAG = '@switchyard-lead';

/** @param {{ tmux: { taggedPanes: (session: string, name: string) => Promise<{ window: string, name: string, pane: string, command: string, value: string }[]> } }} deps */
export function createLeadWindows({ tmux }) {
  /** Each lead window by its task id: { window, pane, place, running }, running false once it's back at its shell. */
  async function list() {
    const panes = await tmux.taggedPanes(TASK_SESSION, LEAD_TAG);
    return new Map(panes.filter((p) => TASK_ID.pattern.test(p.value)).map((p) => [p.value, {
      window: p.window, pane: p.pane, place: `${TASK_SESSION}:${p.name}`, running: !isShell(p.command),
    }]));
  }

  return {
    list,
    /** Where the leads still running are, as "switchyard:<window>". */
    async running() {
      return [...(await list()).values()].filter((w) => w.running).map((w) => w.place);
    },
  };
}
