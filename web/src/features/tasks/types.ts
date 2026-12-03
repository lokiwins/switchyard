import type { RecentSession } from '../../components/OpenMenu';
import type { Approval, Capabilities, LiveSession, Nav, TaskStart } from '../../lib/types';
import type { LeadHarness } from '../../../../shared/lead-harnesses.ts';

/* What /api/hub/tasks and /api/task-tools send (see src/server.js), as far as the Tasks page reads them. */

export type CheckState = 'running' | 'queued' | 'passed' | 'failed' | 'interrupted';
export interface CheckResult {
  name: string;
  command: string;
  state: CheckState;
  exitCode?: number | null;
  detail?: string | null;
  output?: string;
  outOfDate?: boolean;
  startedAt?: number | null;
  finishedAt?: number | null;
  trigger?: string | null;
}

/** A task worktree's review (see src/review.js): how it's going or went, from the instructions every review follows. */
export interface Review {
  state: 'reviewing' | 'needs you' | 'approve' | 'changes' | 'clarify' | 'no verdict';
  sessionId: string;
  startedAt: number;
  /** The reviewer's last reply: its report, once it's done. */
  summary?: string | null;
  session?: LiveSession | null;
  /** The work has commits the review didn't see. */
  outdated?: boolean;
  /** A re-review: the commit the review before it looked at; it covers the commits since. */
  since?: string | null;
  /** The work's history was rewritten since the review before, so this one covers all of it. */
  rewritten?: boolean;
}

/** A worktree working on a task, with its checks and the checks its repo has (added by the page). */
export interface Work {
  path: string;
  repoName: string;
  branch?: string | null;
  pr?: { url: string; number: number; state: string } | null;
  live: LiveSession[];
  recent: RecentSession[];
  review?: Review | null;
  checks: CheckResult[];
  checkNames: string[];
}

export interface HubTask {
  id: string;
  title: string;
  notes: string;
  dueOn: string | null;
  links: string[];
  createdAt?: number;
  closedAt?: number | null;
  closedAs?: 'done' | 'dropped' | null;
  parentId?: string | null;
  // The lead config file a lead you run yourself loads (Start ▾ › Lead from outside); its path, never its token.
  leadConfig?: string | null;
  /** Its lead switchyard runs itself (Start ▾ › Lead with Pydantic AI or Codex), if one was started: which, and whether its window still runs it. */
  harnessLead?: { harness: LeadHarness; running: boolean } | null;
  work: Work[];
}

/** How Start ▾ starts a task: not as lead, as a Claude lead, as a lead switchyard runs itself (Pydantic AI, Codex), or with a lead you run yourself. */
export type Lead = boolean | LeadHarness | 'outside';

/** A task as the page shows it: where it stands, any start under way, its subtasks, and what you've just asked of it. */
export interface ShownTask extends HubTask {
  state: string;
  start: TaskStart & { place?: string } | null;
  subtasks?: ShownTask[];
  creating?: boolean;
  closing?: 'done' | 'dropped' | 'delete';
}

export interface TaskGroup { key: string; label: string; tasks: ShownTask[] }

export interface WorktreeChoice { path: string; taskTitle: string; branch?: string | null; changes: number; unmerged: number }

export interface HubData {
  tasks: (HubTask & { work: Omit<Work, 'checks' | 'checkNames'>[] })[];
  checkedAt: number;
  capabilities: Capabilities;
  repos: { name: string; mainPath: string }[];
  approvals: Approval[];
  checks?: Record<string, CheckResult[]>;
  checkNames?: Record<string, string[]>;
  taskStarts?: TaskStart[];
  worktreeChoices?: WorktreeChoice[];
  nav?: Nav;
}

export interface TaskTool {
  id: string;
  name: string;
  kind?: string;
  available: boolean;
  connected: boolean;
  user?: { username: string } | null;
  workspaceId?: string | null;
  workspaces?: { id: string; name: string }[];
}

export interface Ticket {
  id: string;
  customId?: string | null;
  name: string;
  url?: string;
  status: { name: string; color?: string | null };
  where?: string | null;
  dueAt?: number | null;
}

/** What a task form sends. */
export interface TaskFields { title: string; dueOn: string | null; notes: string; links: string[] }
