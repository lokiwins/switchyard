/*
 * A Claude Code agent team, as switchyard shows it: read from the team's config.json, which Claude Code
 * writes as runtime state while the lead runs and deletes when it exits. Its format isn't documented, so
 * only what's needed is read, and anything not as expected is left out rather than guessed at.
 */

export interface Teammate {
  name: string;
  /** The kind of agent it was started as (general-purpose, or a subagent type's name), when known. */
  agentType: string | null;
  /** How it runs: 'in-process' in the lead's terminal, or in its own pane ('tmux', 'iterm2'), when known. */
  backend: string | null;
}

export interface AgentTeam {
  name: string;
  members: Teammate[];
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
