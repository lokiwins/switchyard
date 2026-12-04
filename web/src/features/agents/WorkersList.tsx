import type { ReactNode } from 'react';
import { EndedFold } from '../../components/EndedFold';

// Set in under the lead's row with a rule down the side, as a task's subtasks are on the Tasks page.
export const nestedListClass = 'col-span-full mt-2 mb-0 ml-6 pl-3 list-none border-l-2 border-gray-200';

/** A lead's workers under its row: the running ones, then the ended ones folded into a count you click to show them. */
export function WorkersList({ lead, running, ended }: { lead: string; running: ReactNode[]; ended: ReactNode[] }) {
  if (running.length + ended.length === 0) return null;
  return (
    <ul className={nestedListClass} aria-label={`Workers of ${lead}`}>
      {running}
      <EndedFold noun="ended worker">{ended}</EndedFold>
    </ul>
  );
}
