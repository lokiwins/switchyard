import type { AgentTeam, Teammate } from '../../../../shared/agent-teams.ts';
import { nestedListClass } from './WorkersList';

const WHERE: Record<string, string> = { 'in-process': 'in the lead\'s terminal', tmux: 'in its own pane', iterm2: 'in its own pane' };

function TeammateRow({ teammate }: { teammate: Teammate }) {
  const where = teammate.backend ? WHERE[teammate.backend] : undefined;
  return (
    <li className="py-1 text-xs text-gray-500">
      {'Teammate '}<span className="text-gray-900">{teammate.name}</span>
      {[teammate.agentType, where].filter(Boolean).map((part) => ` · ${part}`).join('')}
    </li>
  );
}

/** The teammates of a Claude Code agent team, under its lead's row; nothing when it has none. */
export function TeamList({ lead, team }: { lead: string; team: AgentTeam | null | undefined }) {
  if (!team || team.members.length === 0) return null;
  return (
    <ul className={nestedListClass} aria-label={`Team of ${lead}`}>
      {team.members.map((teammate) => <TeammateRow key={teammate.name} teammate={teammate} />)}
    </ul>
  );
}
