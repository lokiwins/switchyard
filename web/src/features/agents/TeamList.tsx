import type { AgentTeam, TeamTask, Teammate } from '../../../../shared/agent-teams.ts';
import { nestedListClass } from './WorkersList';

const WHERE: Record<string, string> = { 'in-process': 'in the lead\'s terminal', tmux: 'in its own pane', iterm2: 'in its own pane' };

function TeammateRow({ teammate }: { teammate: Teammate }) {
  const where = teammate.backend ? WHERE[teammate.backend] : undefined;
  return (
    <li className="py-1 text-xs text-gray-500">
      {'Teammate '}<span className="text-gray-900">{teammate.name}</span>
      {[teammate.agentType, where, teammate.state].filter(Boolean).map((part) => ` · ${part}`).join('')}
    </li>
  );
}

/** A task on the team's shared list: ✓ once done, ○ while open, and who has it when the hooks said. */
function TaskRow({ task }: { task: TeamTask }) {
  return (
    <li className="py-1 text-xs text-gray-500">
      {task.done ? '✓ ' : '○ '}<span className={task.done ? 'text-gray-500' : 'text-gray-900'}>{task.subject}</span>
      {task.owner ? ` · ${task.owner}` : ''}
    </li>
  );
}

/** The teammates of a Claude Code agent team, and its tasks once its hooks told them, under its lead's row; nothing when it has no teammates. */
export function TeamList({ lead, team }: { lead: string; team: AgentTeam | null | undefined }) {
  if (!team || team.members.length === 0) return null;
  return (
    <ul className={nestedListClass} aria-label={`Team of ${lead}`}>
      {team.members.map((teammate) => <TeammateRow key={teammate.name} teammate={teammate} />)}
      {(team.tasks ?? []).map((task) => <TaskRow key={`task-${task.id}`} task={task} />)}
    </ul>
  );
}
