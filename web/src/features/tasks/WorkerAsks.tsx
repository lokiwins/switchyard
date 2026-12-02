import type { Approval } from '../../lib/types';
import { AnswerMenu, PlanButton } from '../agents/controls/answer';
import { ApprovalButtons } from '../agents/controls/approvals';
import { TerminalButton } from '../terminal/TerminalButton';
import { workersAsking } from './task-state';
import type { ShownTask } from './types';

/*
 * On a lead's own row: each of its workers whose session waits on you (a
 * permission prompt, a question, a plan), with what answers it, so you needn't
 * find the worker's row or go to its terminal.
 */

export function WorkerAsks({ subtasks, approvals }: { subtasks: ShownTask[]; approvals: Approval[] }) {
  const asking = workersAsking(subtasks);
  if (asking.length === 0) return null;
  return (
    <div className="grid gap-1 [grid-column:2/-1] max-tablet:[grid-column:1/-1]">
      {asking.map(({ worker, session }) => {
        const mine = approvals.filter((a) => a.sessionId === session.sessionId);
        const [first] = mine;
        return (
          <div key={session.sessionId} data-worker-asks className="flex flex-wrap items-center gap-2 min-w-0 text-xs">
            <span className="truncate min-w-0 text-gray-900"><strong>{worker.title}</strong> needs you</span>
            {first && <span className="truncate min-w-0 text-gray-500 font-mono text-[11.5px]" title={first.summary}>{`${first.toolName}: ${first.summary}`}</span>}
            <div className="flex flex-wrap justify-end gap-1 ml-auto shrink-0">
              <ApprovalButtons approvals={mine} session={session} />
              <PlanButton session={session} approvals={mine} />
              <AnswerMenu session={session} approvals={mine} />
              <TerminalButton session={session} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
