import { createIdleMap } from './idle-map.js';

/*
 * What Claude Code's agent team hooks tell of each team: its shared task list as tasks are created and
 * completed, and whether each teammate is working or idle. Every one of these hooks carries the lead's
 * session id, a teammate's too, so a team is kept by its lead's session. Kept in memory only: a team
 * lasts as long as its lead, and its roster (see claude-teams.js) goes with it.
 *
 * Tasks are heard of only when Claude Code's task tools are on: newer versions leave them out unless
 * CLAUDE_CODE_ENABLE_TODO_TOOLS=1.
 */

/** The hooks read here. SubagentStart isn't a team hook, but it's how a teammate starting work is told: its agent type is its name. */
export const TEAM_EVENTS = ['TaskCreated', 'TaskCompleted', 'TeammateIdle', 'SubagentStart'];

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SUBJECT = 200;
const MAX_NAME = 100;
const MAX_TASKS = 100;
// A team not heard from in this long is forgotten (its lead has long gone, most likely).
const DEFAULT_IDLE_MS = 6 * 60 * 60 * 1000;

const text = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);
const EMPTY = Object.freeze({ tasks: [], teammates: {} });

/** `tasks` with `task` put in place of the one of its id, or at the end; the newest MAX_TASKS kept. */
function putTask(tasks, task) {
  const at = tasks.findIndex((t) => t.id === task.id);
  const next = at === -1 ? [...tasks, task] : tasks.map((t, i) => (i === at ? task : t));
  return next.slice(-MAX_TASKS);
}

/** What one hook does to a team's activity; the activity unchanged when the hook isn't one of these, or isn't as expected. */
const EVENTS = {
  TaskCreated(activity, input) {
    const id = text(input.task_id, MAX_NAME);
    const subject = text(input.task_subject, MAX_SUBJECT);
    if (!id || !subject) return activity;
    const known = activity.tasks.find((t) => t.id === id);
    return { ...activity, tasks: putTask(activity.tasks, { id, subject, owner: text(input.teammate_name, MAX_NAME) ?? known?.owner ?? null, done: known?.done ?? false }) };
  },
  TaskCompleted(activity, input) {
    const id = text(input.task_id, MAX_NAME);
    if (!id) return activity;
    const known = activity.tasks.find((t) => t.id === id);
    const subject = text(input.task_subject, MAX_SUBJECT) ?? known?.subject ?? `Task ${id}`;
    return { ...activity, tasks: putTask(activity.tasks, { id, subject, owner: text(input.teammate_name, MAX_NAME) ?? known?.owner ?? null, done: true }) };
  },
  TeammateIdle(activity, input, at) {
    const name = text(input.teammate_name, MAX_NAME);
    return name ? { ...activity, teammates: { ...activity.teammates, [name]: { state: 'idle', at } } } : activity;
  },
  SubagentStart(activity, input, at) {
    const name = text(input.agent_type, MAX_NAME);
    return name ? { ...activity, teammates: { ...activity.teammates, [name]: { state: 'working', at } } } : activity;
  },
};

/**
 * @param {{ now?: () => number, idleMs?: number, onChange?: () => void }} [deps]
 */
export function createTeamEvents({ now = Date.now, idleMs = DEFAULT_IDLE_MS, onChange = () => {} } = {}) {
  /** lead session id -> { tasks, teammates } */
  const teams = createIdleMap({ idleMs, now });

  return {
    /** One hook's input: applied when it's a team event for a real session, else ignored (it's another hook's). */
    record(input) {
      const id = input?.session_id;
      const apply = typeof input?.hook_event_name === 'string' && Object.hasOwn(EVENTS, input.hook_event_name) ? EVENTS[input.hook_event_name] : null;
      if (!apply || typeof id !== 'string' || !SESSION_ID.test(id)) return;
      const before = teams.get(id) ?? EMPTY;
      const after = apply(before, input, now());
      if (after === before) return;
      teams.set(id, after);
      onChange();
    },

    /** What the hooks have told of the team led by this session: { tasks, teammates }, or null when nothing. */
    get: (leadSessionId) => teams.get(leadSessionId) ?? null,
  };
}
