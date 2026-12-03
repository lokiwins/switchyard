import { branchFromTask } from '../shared/branch-name.ts';
import { LEAD_HARNESSES, LEAD_HARNESS_IDS, isLeadHarness } from '../shared/lead-harnesses.ts';
import { ActionError } from './errors.js';
import { LEAD_TAG } from './lead-windows.js';
import { taskWorktrees, ticketKeys } from './task-links.js';

/*
 * Start on one of your tasks: New task (see tasks.js) in the repo you choose,
 * on a branch that names the task, so its worktree, PR and session show
 * under it, with the agent told the task.
 */

// New task's limit on what's typed after `claude`.
const MAX_PROMPT = 2000;
// A ClickUp task id (as opposed to a custom id like ENG-123): ClickUp reads branches as CU-<id>.
const CLICKUP_ID = /^[a-z0-9]+$/;

/** The task's branch: CU-<id> (or the custom id) when it links a ClickUp ticket, else its own id; then its title's words. */
export function branchForHubTask(task) {
  const [ticket] = ticketKeys(task.links);
  const key = ticket ? (CLICKUP_ID.test(ticket) ? `CU-${ticket}` : ticket) : task.id;
  return `${key}-${branchFromTask(task.title)}`;
}

// What a lead is told besides its task; the tools' own descriptions say the rest.
const LEAD_NOTE = 'You lead this task: you can hand parts of it to worker agents with switchyard\'s start_worker tool '
  + '(each gets a subtask of this task, with its own worktree and branch off yours) and check on them with list_workers. ';
// A Claude lead hears of its workers in its session (see lead-notes.js); a lead with no session here waits for them.
const HEARS_NOTES = 'When a worker needs the user, finishes its turn or stops, switchyard tells you in a note in your session (from switchyard, not the user), '
  + 'so you can end your turn while they work; to wait for them now instead, call wait_for_workers rather than list_workers over and over. ';
const WAITS = 'To wait for your workers, call wait_for_workers rather than list_workers over and over: it returns when one needs the user, '
  + 'finishes its turn or stops. ';
const LEAD_ACTS = 'When a worker asks permission and the note says you may answer, allow or deny it with answer_worker, judging it against the task; '
  + 'deny with a reason, or leave it to the user, when unsure. '
  + 'When one is done, run its checks with run_checks, then merge its branch into yours with merge_worker.';

/**
 * What the agent is told: the title, the notes on one line, then the ticket links to read; and, for a lead, that it leads,
 * and how it hears of its workers: in its session, or (`hearsNotes` false, a lead with no session here) by waiting for them.
 */
export function promptForHubTask(task, { lead = false, hearsNotes = true } = {}) {
  const notes = task.notes.split(/\s*\n\s*/).filter(Boolean).join(' ');
  const leadNote = lead && `${LEAD_NOTE}${hearsNotes ? HEARS_NOTES : WAITS}${LEAD_ACTS}`;
  const parts = [task.title, notes, task.links.length > 0 && `Tickets: ${task.links.join(' ')}`, leadNote].filter(Boolean);
  const prompt = parts.join('. ').replace(/\.\.\s/g, '. ');
  if (prompt.length > MAX_PROMPT) throw new ActionError(400, `The task, its notes and links come to more than ${MAX_PROMPT} characters; shorten the notes to start it`);
  return prompt;
}

/** The parent's branch in `repo`, for a subtask started there to begin from; null when it has none there. */
function parentBranch(tasks, task, repos, repoPath) {
  const parent = task.parentId ? tasks.find((t) => t.id === task.parentId) : null;
  const repo = repos.find((r) => r.mainPath === repoPath);
  if (!parent || !repo) return null;
  return taskWorktrees(parent, [repo])[0]?.worktree.branch ?? null;
}

// lead: 'outside' — you run the lead yourself (any agent that speaks MCP), with the config file switchyard writes.
const OUTSIDE = 'outside';
// lead: 'pydantic-ai' or 'codex' — a lead switchyard runs itself (see shared/lead-harnesses.ts).
const LEAD_KINDS = ['true', 'false', ...[...LEAD_HARNESS_IDS, OUTSIDE].map((kind) => `"${kind}"`)].join(', ');

/** Whether to start as the task's lead: true (Claude), a harness ('pydantic-ai', 'codex'), 'outside', or false when left out. Only a top-level task leads. */
function parseLead(body, task) {
  const lead = body.lead ?? false;
  if (typeof lead !== 'boolean' && lead !== OUTSIDE && !isLeadHarness(lead)) {
    throw new ActionError(400, `Expected lead to be one of ${LEAD_KINDS}`);
  }
  if (lead && task.parentId) throw new ActionError(400, 'A subtask can\'t lead: workers are one level deep');
  return lead;
}

/**
 * @param {{ taskHub: { list }, newTask: { startTask, makeWorktree?, runInWorktree? }, rediscover?: () => Promise<unknown>,
 *   getRepos?: () => Promise<{ mainPath: string }[]>,
 *   writeLeadConfig?: ((taskId: string, options?: { harness?: string }) => Promise<{ mcpConfig: string, settings: string, mcpHeaders?: string }>) | null,
 *   prepareWorker?: ((taskId: string) => Promise<{ permissionMode?: string, settings?: string }>) | null,
 *   harnessLeads?: Record<string, { check: () => Promise<void> }>,
 *   leadWindows?: { list: () => Promise<Map<string, { window: string, running: boolean, place: string }>> } }} deps
 *   `getRepos()` gives the repos and their worktrees, to find a parent's (or the task's own) branch; `writeLeadConfig(id)` writes
 *   the files a lead starts with and gives their paths, { mcpConfig, settings } (see lead-access.js);
 *   `prepareWorker(id)` gives how a worker starts, { permissionMode?, settings? } (see worker-launch.js);
 *   `harnessLeads` are the leads New task starts in place of an agent, by harness (Pydantic AI, see pydantic-lead.js;
 *   Codex, see codex-lead.js); `leadWindows` finds the windows such leads run in (see lead-windows.js).
 */
export function createHubStarter({
  taskHub, newTask, rediscover = async () => {}, getRepos = async () => [], writeLeadConfig = null, prepareWorker = null, harnessLeads = {},
  leadWindows = { list: async () => new Map() },
}) {
  /** The task's worktree, then its lead config file, and no session: { path, branch, mcpConfig }. The token stays in the file. */
  async function leadFromOutside(task, repo) {
    if (!writeLeadConfig || !newTask.makeWorktree) throw new ActionError(501, 'Leading from outside is not set up');
    const made = await newTask.makeWorktree({ repo, branch: branchForHubTask(task), prompt: task.title });
    const { mcpConfig } = await writeLeadConfig(task.id);
    await rediscover().catch(() => {});
    return { path: made.path, branch: made.branch, mcpConfig };
  }

  /**
   * A lead switchyard runs itself (`harness`: Pydantic AI or Codex) in the task's window, with the lead's MCP config,
   * the window tagged with the task; refused first when it can't run (its model server isn't answering, say). When the
   * task already has its worktree in `repo` (its lead ended, say), it starts again there, in place of its old window
   * (see tasks.js runInWorktree).
   */
  async function leadWithHarness(harness, task, repo) {
    const lead = Object.hasOwn(harnessLeads, harness) ? harnessLeads[harness] : null;
    if (!lead || !writeLeadConfig) throw new ActionError(501, `Leading with ${LEAD_HARNESSES[harness]} is not set up`);
    await lead.check();
    const prompt = promptForHubTask(task, { lead: true, hearsNotes: false });
    const repos = (await getRepos()).filter((r) => r.mainPath === repo);
    const existing = taskWorktrees(task, repos)[0]?.worktree ?? null;
    if (existing && !newTask.runInWorktree) throw new ActionError(501, 'Starting a lead again in its worktree is not set up');
    const { mcpConfig, mcpHeaders } = await writeLeadConfig(task.id, { harness });
    const files = { mcpConfig, ...(mcpHeaders ? { mcpHeaders } : {}) };
    const run = { provider: lead, tags: { [LEAD_TAG]: task.id } };
    const started = existing
      ? await /** @type {Function} */ (newTask.runInWorktree)({ path: existing.path, prompt }, files, { ...run, replace: (await leadWindows.list()).get(task.id) ?? null })
      : await newTask.startTask({ repo, branch: branchForHubTask(task), prompt }, files, run);
    await rediscover().catch(() => {});
    return started;
  }

  return {
    /**
     * Start a task; with `lead`, as its lead, able to start workers through switchyard's MCP tools.
     * With `worker` (only from a lead's start_worker, never the page), as a worker, with the Workers settings.
     */
    async start(body, { worker = false } = {}) {
      const tasks = await taskHub.list();
      const task = tasks.find((t) => t.id === body?.id);
      if (!task) throw new ActionError(404, 'That task is not there any more');
      if (task.closedAs) throw new ActionError(409, `That task is ${task.closedAs}; Reopen it to start it`);
      const lead = parseLead(body, task);
      if (lead && !writeLeadConfig) throw new ActionError(501, 'Starting as lead is not set up');
      // A subtask started in its parent's repo begins from the parent's branch, so its work can be merged back there.
      const base = task.parentId ? parentBranch(tasks, task, await getRepos(), body.repo) : null;
      if (lead === OUTSIDE) return leadFromOutside(task, body.repo);
      if (isLeadHarness(lead)) return leadWithHarness(lead, task, body.repo);
      const prompt = promptForHubTask(task, { lead });
      const options = lead && writeLeadConfig ? await writeLeadConfig(task.id) : worker && prepareWorker ? await prepareWorker(task.id) : {};
      const started = await newTask.startTask({
        repo: body.repo,
        branch: branchForHubTask(task),
        prompt,
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(base ? { base } : {}),
      }, options);
      // The repo list is cached for a minute; look again now so the new worktree shows under the task.
      await rediscover().catch(() => {});
      return started;
    },
  };
}
