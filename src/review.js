import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ActionError } from './errors.js';
import { run } from './exec.js';
import { writePrivateFile } from './json-store.js';
import { taskWorktrees } from './task-links.js';
import { freeWindowName, runInWindow } from './task-session.js';
import { fillInstructions, parseReviewVerdict, sinceLastReview } from '../shared/review-instructions.ts';

/*
 * Review: a second Claude reads a task's work and reports what's wrong with it.
 * It's told what Settings › Review Agent Configuration says, the instructions
 * every review agent follows (see shared/review-instructions.ts), filled with
 * the task as the change's intent: its title, its notes and its checks, and
 * what to compare with. It is read-only (its settings deny editing, and
 * anything beyond reading and git history asks you), and runs in its own tmux
 * window in the worktree. Review again after new commits reviews just those,
 * given the last report. switchyard chooses its session id, so the report and
 * its verdict are read back from its transcript, running or ended.
 */

// The prompt is typed after `claude`, like New task's: one line; the title in it is cut to this.
const MAX_PROMPT_TITLE = 200;
// How long a review with no session or reply yet still counts as starting.
const STARTING_MS = 2 * 60_000;

/** What a reviewer may do without asking, and may never do. */
export const REVIEWER_SETTINGS = Object.freeze({
  permissions: Object.freeze({
    allow: Object.freeze([
      'Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)',
      'Bash(cat:*)', 'Bash(ls:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)',
    ]),
    // git's options that write a file (--output) or read one from anywhere on disk (--no-index), on any git command.
    deny: Object.freeze(['Edit', 'Write', 'NotebookEdit', 'Bash(git * --output*)', 'Bash(git * --no-index*)']),
  }),
});

const oneLine = (text) => String(text ?? '').split(/\s*\n\s*/).filter(Boolean).join(' ');
// A sentence's own full stop, taken off so the prompt adds just one.
const sentence = (text) => oneLine(text).replace(/[.\s]+$/, '');
const checkWords = (checks) => checks.map((c) => `${c.name} ${c.state}${c.outOfDate ? ' (out of date)' : ''}`).join(', ');

/**
 * The task as the review instructions are filled with it: its title as the intent, its notes and checks as the
 * description, and the branch it's compared with.
 * @returns {import('../shared/review-instructions.ts').ChangeFacts}
 */
export function taskFacts({ task, repo, branch, base, checks, files }) {
  const notes = String(task.notes ?? '').trim();
  return {
    what: `Task ${task.id} in ${repo.name}, on branch ${branch}`,
    title: oneLine(task.title),
    description: [notes, checks.length > 0 && `Its checks: ${checkWords(checks)}.`].filter(Boolean).join('\n\n'),
    base,
    head: branch,
    files,
  };
}

/** The one line typed after `claude`: what to review, and where its instructions are. */
function reviewPrompt({ title, branch, file, since }) {
  const shortTitle = title.length > MAX_PROMPT_TITLE ? `${title.slice(0, MAX_PROMPT_TITLE - 1)}…` : title;
  const what = since ? `Re-review the new commits on branch ${branch} since ${since.slice(0, 7)}` : `Review the work on branch ${branch}`;
  return `${what} in this folder, for the task: ${sentence(shortTitle)}. Your instructions are in ${file}: read that file first and follow it. Don't change any files.`;
}

/** A repo's default branch, as origin has it (origin/main); else the branch its main checkout is on. */
export async function gitDefaultBranch(mainPath) {
  const git = (args) => run('git', ['-C', mainPath, ...args]).then((out) => out.trim());
  return git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    .catch(() => git(['rev-parse', '--abbrev-ref', 'HEAD']))
    .catch(() => 'main');
}

/** The branch the work started from: the parent's in that repo for a subtask, else the repo's default branch. */
async function baseFor(task, tasks, repo, repos, defaultBranch) {
  const parent = task.parentId ? tasks.find((t) => t.id === task.parentId) : null;
  const parentWork = parent ? taskWorktrees(parent, repos).find((w) => w.repo.mainPath === repo.mainPath) : null;
  return parentWork?.worktree.branch ?? defaultBranch(repo.mainPath);
}

/**
 * The tasks' work lines, each with `review`, its latest review's status, and with the reviewer's session
 * taken out of the work's own sessions (so its controls, and a lead, don't mistake it for the work's agent).
 * `statuses` is { taskId: [status…] } (see status below).
 */
export function withReviews(tasks, statuses) {
  return tasks.map((task) => {
    const reviews = statuses[task.id] ?? [];
    if (reviews.length === 0) return task;
    const reviewerIds = new Set(reviews.map((r) => r.sessionId));
    return {
      ...task,
      work: task.work.map((link) => {
        const review = reviews.find((r) => r.path === link.path);
        if (!review) return link;
        const session = (link.live ?? []).find((s) => s.sessionId === review.sessionId) ?? null;
        return {
          ...link,
          live: (link.live ?? []).filter((s) => !reviewerIds.has(s.sessionId)),
          recent: (link.recent ?? []).filter((s) => !reviewerIds.has(s.sessionId)),
          review: { ...review, session },
        };
      }),
    };
  });
}

/**
 * @param {{ taskHub: { list, noteReview }, tmux, provider: () => import('./agents/providers.js').AgentProvider, getRepos: () => Promise<object[]>,
 *   checkResults: (opts: { repos }) => Promise<object>, readSession: (cwd, sessionId) => Promise<{ lastReply?: string|null }|null>,
 *   instructions: () => string, defaultBranch?: (mainPath: string) => Promise<string>, dir: string, newSessionId?: () => string,
 *   now?: () => number, starts?: { track }, limit?: { check }, withHooks?: (settings: object) => object,
 *   git?: (cwd: string, args: string[]) => Promise<string> }} deps
 *   `instructions()` is Settings › Review Agent Configuration, read each time.
 */
export function createReviews({
  taskHub, tmux, provider, getRepos, checkResults, readSession, instructions, defaultBranch = gitDefaultBranch, dir, newSessionId = randomUUID,
  now = Date.now, starts = { track: () => {} }, limit = { check: async () => {} }, withHooks = (settings) => settings,
  git = (cwd, args) => run('git', ['-C', cwd, ...args]),
}) {
  const settingsFile = join(dir, 'reviewer.settings.json');
  // Each worktree's review instructions, and the last report a re-review builds on.
  const instructionsFile = (task, path) => join(dir, 'reviews', `${task.id}-${basename(path)}.md`);
  const previousFile = (task, path) => join(dir, 'reviews', `${task.id}-${basename(path)}.previous.md`);
  const headOf = (path) => git(path, ['rev-parse', 'HEAD']).then((out) => out.trim(), () => null);

  /**
   * A review's status: reviewing while its session runs with no verdict yet (needs you while it shows a
   * prompt); then passed, changes, or no verdict.
   */
  async function status(review, liveSessions) {
    const session = liveSessions.find((s) => s.sessionId === review.sessionId);
    const live = Boolean(session);
    const summary = (await readSession(review.path, review.sessionId))?.lastReply ?? null;
    const verdict = parseReviewVerdict(summary);
    // Just started, Claude may not have shown up yet (or still be asking to trust the folder).
    const starting = !summary && now() - review.startedAt < STARTING_MS;
    // A reviewer asking you something needs you, even after a verdict (it may be asking about it).
    const state = session?.needsYou ? 'needs you' : verdict ?? (live || starting ? 'reviewing' : 'no verdict');
    // New commits since it looked: Review again then reviews just those.
    const head = review.headSha ? await headOf(review.path) : null;
    return { ...review, live, state, summary, outdated: Boolean(head && head !== review.headSha) };
  }

  return {
    status,

    /** Each task's reviews' statuses, by task id. */
    async forTasks(tasks, liveSessions = []) {
      const entries = await Promise.all(tasks.filter((t) => t.reviews?.length > 0).map(async (task) => [
        task.id, await Promise.all(task.reviews.map((review) => status(review, liveSessions))),
      ]));
      return Object.fromEntries(entries);
    },

    /** Start a reviewer on one of a task's worktrees: { id, path }. */
    async start(body) {
      const tasks = await taskHub.list();
      const task = tasks.find((t) => t.id === body?.id);
      if (!task) throw new ActionError(404, 'That task is not there any more');
      if (task.closedAs) throw new ActionError(409, `That task is ${task.closedAs}; reopen it to review its work`);
      const repos = await getRepos();
      const found = taskWorktrees(task, repos).find(({ worktree }) => worktree.path === body?.path);
      if (!found) throw new ActionError(404, 'That folder is not one of this task\'s worktrees');
      const { repo, worktree } = found;
      // The last review of this worktree, if any: one still running is waited for; a done one, built on.
      const last = (task.reviews ?? []).find((r) => r.path === worktree.path);
      if (last && (worktree.agents?.live ?? []).some((s) => s.sessionId === last.sessionId)) {
        throw new ActionError(409, 'A review of this worktree is already running');
      }
      const agent = provider();
      if (!agent.takesLaunchOptions) throw new ActionError(400, `${agent.label} can't review`);
      await limit.check();
      const checks = (await checkResults({ repos }))[worktree.path] ?? [];
      const base = await baseFor(task, tasks, repo, repos, defaultBranch);
      const headSha = await headOf(worktree.path);
      // New commits on top of what the last review looked at are reviewed on their own, with its report; a history
      // rewritten since (a rebase, a reset) leaves nothing to build on, so it's all reviewed again.
      const lastReport = last ? (await readSession(last.path, last.sessionId))?.lastReply ?? null : null;
      const moved = Boolean(last?.headSha && headSha) && last.headSha !== headSha;
      const kept = moved && await git(worktree.path, ['merge-base', '--is-ancestor', last.headSha, headSha]).then(() => true, () => false);
      const since = kept && lastReport ? last.headSha : null;
      const rewritten = moved && !kept;
      const files = await git(worktree.path, ['diff', '--name-only', `${base}...HEAD`])
        .then((out) => out.split('\n').filter(Boolean), () => []);

      const facts = taskFacts({ task, repo, branch: worktree.branch, base, checks, files });
      const file = instructionsFile(task, worktree.path);
      if (since) await writePrivateFile(join(dir, 'reviews'), previousFile(task, worktree.path), `${String(lastReport).trimEnd()}\n`);
      else await rm(previousFile(task, worktree.path), { force: true });
      await writePrivateFile(join(dir, 'reviews'), file,
        fillInstructions(instructions(), facts) + (since ? sinceLastReview(since, previousFile(task, worktree.path)) : ''));
      await writePrivateFile(dir, settingsFile, `${JSON.stringify(withHooks(REVIEWER_SETTINGS), null, 2)}\n`);
      const sessionId = newSessionId();
      const command = agent.launchCommand(reviewPrompt({ title: facts.title, branch: worktree.branch, file, since }), {
        name: `Review · ${oneLine(task.title)}`, sessionId, permissionMode: 'manual', settings: settingsFile,
      });
      const window = await freeWindowName(tmux, `review-${basename(worktree.path)}`);
      const opened = await runInWindow(tmux, { name: window, cwd: worktree.path, command });
      // Watched like New task's start (see task-starts.js): a folder Claude hasn't trusted asks on the task's row.
      starts.track({ path: worktree.path, place: opened.place, pane: opened.pane, command: agent.command });
      await taskHub.noteReview(task.id, { path: worktree.path, sessionId, startedAt: now(), headSha, since, rewritten });
      return { sessionId, window, since, rewritten };
    },
  };
}
