import type { RecentSession } from '../../components/OpenMenu';
import type { Capabilities, HubTaskRef, LiveSession, Nav, Transcript, TrackerTask } from '../../lib/types';
import type { Review } from '../tasks/types';

/* What /api/state sends (see src/state.js), as far as the Worktrees page reads it. */

export interface GitStatus {
  ahead: number;
  behind: number;
  changed: number;
  untracked: number;
  conflicted: number;
  upstream?: string | null;
  error?: string;
}

export interface WorktreePr {
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED' | string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  mergeStateStatus?: string | null;
  checks?: { state: string; passing: number; failing: number; pending: number; heldCount?: number } | null;
}

export interface LastSession { sessionId: string; resumeCommand: string; updatedAt?: number; transcript?: Transcript & { endState?: string | null } }

export interface WorktreeRow {
  path: string;
  branch?: string | null;
  head?: string | null;
  detached?: boolean;
  isMain?: boolean;
  locked?: boolean;
  prunable?: boolean;
  needsAttention?: boolean;
  canMakeTask?: boolean;
  flags: string[];
  lastActivityAt?: number | null;
  lastCommit?: { subject?: string } | null;
  status?: GitStatus | null;
  pr?: WorktreePr | null;
  task?: TrackerTask | null;
  hubTask?: HubTaskRef | null;
  /** Its latest review (see src/review.js), its reviewer's session apart from `agents`. */
  review?: Review | null;
  agents: { live: LiveSession[]; last?: LastSession | null; recent?: RecentSession[] };
}

export interface RepoGroup { name: string; mainPath: string; github?: string | null; worktrees: WorktreeRow[] }

export interface OrphanPr { url: string; number: number; title: string; isDraft?: boolean; updatedAt: string; repository: { nameWithOwner: string } }

/** A folder git no longer knows, named like a repo's worktrees (see src/worktree-leftovers.js). */
export interface LeftoverFolder { path: string; repo: string; mainPath: string; reason: 'no-git' | 'broken-git'; modifiedAt: number | null }

export interface StateData {
  generatedAt: number;
  roots: string[];
  repos: RepoGroup[];
  prsWithoutWorktree: OrphanPr[];
  leftoverFolders?: LeftoverFolder[];
  /** Every running session; those with `folderGone` are listed with the leftovers. */
  liveSessions?: LiveSession[];
  errors: { source: string; message: string }[];
  capabilities: Capabilities;
  nav?: Nav;
}
