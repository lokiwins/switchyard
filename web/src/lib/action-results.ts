import type { ActionPath } from '../../../shared/actions.ts';
import type { FocusResult } from '../features/agents/controls/session';
import type { ReadTicket } from '../features/panes/TicketCard';
import type { SettingsView } from '../features/settings/form';
import type { ChangeResult } from '../features/tasks/api';
import type { TaskTool } from '../features/tasks/types';
import type { CleanupResult } from '../features/worktrees/CleanupMenu';
import type { StartResult } from './pending-tasks';

/*
 * What each action answers with, for the pages that read it (see post() in api.ts). An action
 * not listed answers with nothing a page uses. Its body's type comes from shared/actions.ts.
 */

/** Where a session was opened or resumed: its tmux window, or the terminal host. */
interface Opened { window?: string; host?: string }
type ToolsChange = { tools: TaskTool[] };

/** A PR review agent started: a re-review covers the commits `since` the last one (see src/pr-review.js). */
interface ReviewStarted { sessionId: string; window: string; path: string; since: string | null; rewritten: boolean }

interface ActionResults {
  '/api/prs/review': ReviewStarted;
  '/api/settings/save': SettingsView;
  '/api/terminal/focus': FocusResult;
  '/api/terminal/show-sessions': { precision: string };
  '/api/terminal/reply': { queued: boolean };
  '/api/terminal/answer': { answered: string };
  '/api/terminal/resume': Opened;
  '/api/terminal/open': Opened;
  '/api/tasks/new': StartResult;
  '/api/worktrees/cleanup': CleanupResult;
  '/api/worktrees/leftovers/trash': { removed: string; trashedAs: string };
  '/api/hub/ticket/status': ReadTicket;
  '/api/hub/tasks/create': ChangeResult & { title: string };
  '/api/hub/tasks/update': ChangeResult;
  '/api/hub/tasks/close': ChangeResult;
  '/api/hub/tasks/reopen': ChangeResult;
  '/api/hub/tasks/delete': ChangeResult;
  '/api/hub/tasks/start': ChangeResult;
  '/api/hub/tasks/review': ChangeResult;
  '/api/worktrees/review': { sessionId: string; window: string; since: string | null; rewritten: boolean };
  '/api/checks/run': ChangeResult;
  '/api/task-tools/connect': ToolsChange;
  '/api/task-tools/disconnect': ToolsChange;
  '/api/task-tools/workspace': ToolsChange;
}

export type ActionResult<P extends ActionPath> = P extends keyof ActionResults ? ActionResults[P] : unknown;
