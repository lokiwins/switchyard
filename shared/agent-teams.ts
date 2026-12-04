/*
 * A Claude Code agent team, as switchyard shows it: read from the team's config.json, which Claude Code
 * writes as runtime state while the lead runs and deletes when it exits. Its format isn't documented, so
 * only what's needed is read, and anything not as expected is left out rather than guessed at.
 */

/** What a teammate is doing, as its hooks last told: working on something, or idle, waiting for more. */
export type TeammateState = 'working' | 'idle';

export interface Teammate {
  name: string;
  /** The kind of agent it was started as (general-purpose, or a subagent type's name), when known. */
  agentType: string | null;
  /** How it runs: 'in-process' in the lead's terminal, or in its own pane ('tmux', 'iterm2'), when known. */
  backend: string | null;
  /** Only once the team's hooks have been heard from; null when they've said nothing of this teammate. */
  state?: TeammateState | null;
}

/** A task on the team's shared task list, as its hooks told of it (see team-events.js). */
export interface TeamTask {
  id: string;
  subject: string;
  /** The teammate that created or completed it, when the hook said. */
  owner: string | null;
  done: boolean;
}

export interface AgentTeam {
  name: string;
  members: Teammate[];
  /** Only once the team's hooks have been heard from. */
  tasks?: TeamTask[];
}

/** What a team's hooks have told of it, by its lead's session (see team-events.js). */
export interface TeamActivity {
  tasks: TeamTask[];
  teammates: Record<string, { state: TeammateState; at: number }>;
}

// Generous for a name or a type; anything longer is cut, not trusted.
const MAX_TEXT = 100;
const MAX_MEMBERS = 50;
const LEAD_TYPE = 'team-lead';

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value.slice(0, MAX_TEXT) : null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function teammate(member: unknown, leadAgentId: unknown): Teammate | null {
  if (!isRecord(member)) return null;
  const name = text(member.name);
  if (!name || member.agentType === LEAD_TYPE || (leadAgentId && member.agentId === leadAgentId)) return null;
  return { name, agentType: text(member.agentType), backend: text(member.backendType) };
}

/** The team in a parsed config.json, with its lead's session id; null when it isn't a team config as known. */
export function teamFromConfig(config: unknown): { leadSessionId: string; team: AgentTeam } | null {
  if (!isRecord(config)) return null;
  const name = text(config.name);
  const leadSessionId = text(config.leadSessionId);
  if (!name || !leadSessionId) return null;
  const members = Array.isArray(config.members)
    ? config.members.map((member) => teammate(member, config.leadAgentId)).filter((m): m is Teammate => m !== null).slice(0, MAX_MEMBERS)
    : [];
  return { leadSessionId, team: { name, members } };
}

/**
 * `team` with what its hooks told: its tasks, and each teammate's state. Only teammates on the roster get one: the
 * lead's own subagents start the same way, under their type's name, and aren't teammates.
 */
export function withActivity(team: AgentTeam, activity: TeamActivity | null): AgentTeam {
  if (!activity) return team;
  const members = team.members.map((member) => ({ ...member, state: (Object.hasOwn(activity.teammates, member.name) ? activity.teammates[member.name]?.state : null) ?? null }));
  return { ...team, members, tasks: activity.tasks };
}
