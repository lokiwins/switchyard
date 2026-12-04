import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { branchFromTask } from '../shared/branch-name.ts';
import { fitsPrompt } from '../shared/task-limits.ts';
import { ActionError } from './errors.js';
import { run } from './exec.js';
import { TASK_SESSION, freeWindowName, runInWindow } from './task-session.js';
import { hasControlCharacters, windowNameFor } from './tmux.js';
import { WORKER_MODES } from './settings.js';
import { log } from './log.js';
import { queueWorktreeChanges } from './worktree-changes.js';

// git's own check runs too; this keeps names to characters that need no quoting anywhere.
const BRANCH_PATTERN = /^(?![-./])[A-Za-z0-9._/-]{1,100}(?<![./])$/;
// A branch named after the task gets -2, -3… when taken, up to this.
const MAX_NAME_TRIES = 20;
// Fetching the default branch is a nicety; a slow or offline remote shouldn't hold up the task.
const FETCH_TIMEOUT_MS = 15_000;
// switchyard runs in your terminal: a credential prompt there would hang the request instead.
const NO_PROMPT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };


const runGit = (args, options) => run('git', args, options);

/**
 * { repo, branch, prompt, provider, base } from the New task form. The task
 * is required; the branch, null when left empty, the agent provider's id,
 * null for the default, and the local branch to start from (a subtask's
 * parent's), null for the default branch, are optional.
 */
export function parseNewTask(body) {
  const repo = body?.repo;
  const branch = typeof body?.branch === 'string' ? body.branch.trim() : '';
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (typeof repo !== 'string' || !repo) throw new ActionError(400, 'Choose a repository');
  if (!prompt) throw new ActionError(400, 'Say what the task is');
  if (hasControlCharacters(prompt) || prompt.startsWith('-')) throw new ActionError(400, 'The task must be one line of text, not starting with "-"');
  if (!fitsPrompt(prompt)) throw new ActionError(400, 'The task is too long to start it with; shorten it');
  if (branch && !BRANCH_PATTERN.test(branch)) {
    throw new ActionError(400, 'A branch name uses letters, digits, ".", "_", "-" and "/", and cannot start with "-"');
  }
  if (body.provider !== undefined && body.provider !== null && typeof body.provider !== 'string') throw new ActionError(400, 'Expected provider to be an agent id');
  const base = body.base ?? null;
  if (base !== null && (typeof base !== 'string' || !BRANCH_PATTERN.test(base))) throw new ActionError(400, 'The branch to start from must be a branch name');
  return {
    repo, branch: branch || null, prompt, provider: body.provider ?? null, base,
  };
}

/** The launch options given, checked: a permission mode from the fixed list, and the files' paths (a Codex lead's token file too). */
function launchOptions({ permissionMode = null, settings = null, mcpConfig = null, mcpHeaders = null }) {
  // "claude" (your Claude default) is sent as no mode at all; bypassPermissions and the like never.
  if (permissionMode !== null && (permissionMode === 'claude' || !WORKER_MODES.includes(permissionMode))) {
    throw new ActionError(400, `${permissionMode} is not a permission mode a worker can start in`);
  }
  return Object.fromEntries(Object.entries({ permissionMode, settings, mcpConfig, mcpHeaders }).filter(([, value]) => value));
}

/** Beside the main checkout, named <repo>-<last branch segment>, like "my-repo-login-bug" for "fix/login-bug". */
export function worktreePathFor(repo, branch) {
  return join(dirname(repo.mainPath), `${repo.name}-${branch.split('/').pop()}`);
}

/**
 * New task: a worktree on a branch (named after the task unless you name
 * one), and a window in the switchyard tmux session running the agent (Claude
 * Code unless another provider is asked for) on the task. Repos must be ones switchyard discovered; git and tmux get every
 * value as its own argument.
 */
export function createTaskService({
  stateService, tmux, agents, starts = { track: (/** @type {{ path: string, place: string, pane: string, command?: string }} */ _start) => {} }, git = runGit, exists = existsSync, limit = { check: async () => {} },
  // The settings file a session with none of its own starts with: switchyard's session event hooks (see session-events.js).
  defaultSettings = async () => /** @type {string | null} */ (null),
}) {
  const gitIn = queueWorktreeChanges((dir, args, options) => git(['-C', dir, ...args], options));

  async function refExists(dir, ref) {
    try {
      await gitIn(dir, ['show-ref', '--verify', '--quiet', ref]);
      return true;
    } catch {
      return false;
    }
  }

  /** origin's default branch, freshly fetched when possible; HEAD when there is no origin. */
  async function baseRef(dir) {
    let remoteHead;
    try {
      remoteHead = (await gitIn(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).trim();
    } catch {
      return 'HEAD';
    }
    const [remote, ...rest] = remoteHead.split('/');
    await gitIn(dir, ['fetch', '--quiet', remote, rest.join('/')], { timeout: FETCH_TIMEOUT_MS, env: NO_PROMPT_ENV }).catch((error) => {
      // Offline, say: the task starts from what's here.
      log.warn(`fetching ${remoteHead} before starting a task`, error);
    });
    return remoteHead;
  }

  async function checkBranchName(dir, branch) {
    try {
      await gitIn(dir, ['check-ref-format', '--branch', branch]);
    } catch {
      throw new ActionError(400, `"${branch}" is not a valid branch name`);
    }
  }

  async function addWorktree(dir, path, branch, base) {
    await gitIn(dir, ['worktree', 'add', ...await worktreeArgs(dir, path, branch, base)]).catch((error) => {
      throw new ActionError(409, `Could not create the worktree: ${error.message}`);
    });
  }

  /** Check out your branch; else track origin's branch of that name; else branch from `base` (a local branch) or the default branch. */
  async function worktreeArgs(dir, path, branch, base) {
    if (await refExists(dir, `refs/heads/${branch}`)) return [path, branch];
    if (await refExists(dir, `refs/remotes/origin/${branch}`)) return ['--track', '-b', branch, path, `origin/${branch}`];
    // --no-track: a branch made from origin/main (or another task's branch) must not push to it.
    return ['--no-track', '-b', branch, path, base ?? await baseRef(dir)];
  }

  /** Whether a new task could use `branch`: no such branch here or on origin, and no folder or tab of its name. */
  async function isFree(repo, branch) {
    const path = worktreePathFor(repo, branch);
    if (exists(path)) return false;
    if (await refExists(repo.mainPath, `refs/heads/${branch}`)) return false;
    if (await refExists(repo.mainPath, `refs/remotes/origin/${branch}`)) return false;
    return !(await tmux.hasWindow(TASK_SESSION, windowNameFor(basename(path))));
  }

  /** A new branch named after the task: its words, then -2, -3… if that's taken. */
  async function branchForTask(repo, prompt) {
    const base = branchFromTask(prompt);
    for (let n = 1; n <= MAX_NAME_TRIES; n += 1) {
      const branch = n === 1 ? base : `${base}-${n}`;
      if (await isFree(repo, branch)) return branch;
    }
    throw new ActionError(409, `Branches named like ${base} are all taken; give the branch a name`);
  }

  /** Undo a half-started task so a retry starts clean; the branch is kept, and a retry checks it out. */
  async function rollBack(dir, path) {
    await gitIn(dir, ['worktree', 'remove', path]).catch((error) => log.warn(`removing ${path} after its task failed to start`, error));
  }

  /** Open the task's window and start the agent in it; on failure, remove the worktree too, so a retry starts clean. */
  async function startAgent(provider, mainPath, path, name, prompt, options, tags) {
    try {
      return await runInWindow(tmux, { name, cwd: path, command: provider.launchCommand(prompt, options), prompt, tags });
    } catch (error) {
      await rollBack(mainPath, path);
      throw error;
    }
  }

  /** The repo (one switchyard discovered), the branch (named after the task when not chosen) and the worktree's path. */
  async function placeFor(mainPath, chosen, prompt) {
    const state = await stateService.getState();
    const repo = state.repos.find((r) => r.mainPath === mainPath);
    if (!repo) throw new ActionError(404, 'That folder is not one of your repositories');
    const branch = chosen ?? await branchForTask(repo, prompt);
    await checkBranchName(mainPath, branch);
    return { repo, branch, path: worktreePathFor(repo, branch) };
  }

  /** Whether git lists `path` as a worktree of the repo on `branch`: asked now, as the repo list may be a minute old. */
  async function isWorktreeOn(mainPath, path, branch) {
    const listed = await gitIn(mainPath, ['worktree', 'list', '--porcelain']);
    return listed.split(/\n\n+/).some((entry) => {
      const lines = entry.split('\n');
      return lines.includes(`worktree ${path}`) && lines.includes(`branch refs/heads/${branch}`);
    });
  }

  async function checkBase(repo, base) {
    if (base && !await refExists(repo.mainPath, `refs/heads/${base}`)) throw new ActionError(409, `The branch to start from, ${base}, isn't in ${repo.name}`);
  }

  /**
   * The task's worktree, and no agent: for a lead you run yourself (see hub-start.js). Kept when it's
   * already there on the branch, so asking again is harmless; any other folder of its name is refused.
   */
  async function makeWorktree(body) {
    const { repo: mainPath, branch: chosen, prompt, base } = parseNewTask(body);
    const { repo, branch, path } = await placeFor(mainPath, chosen, prompt);
    if (exists(path)) {
      if (await isWorktreeOn(mainPath, path, branch)) return { path, branch };
      throw new ActionError(409, `${path} already exists, and isn't a worktree on ${branch}`);
    }
    await checkBase(repo, base);
    await addWorktree(mainPath, path, branch, base);
    return { path, branch };
  }

  /**
   * `launch` is how a lead or a worker starts (see hub-start.js): { permissionMode, settings, mcpConfig, mcpHeaders }; `run.provider`,
   * a program to run in place of the agent asked for (switchyard's Pydantic AI lead, see pydantic-lead.js), and
   * `run.tags`, tmux options its window is tagged with (see lead-windows.js). All come from switchyard itself, never
   * from the page's body.
   */
  async function startTask(body, launch = {}, run = {}) {
    const {
      repo: mainPath, branch: chosen, prompt, provider: providerId, base,
    } = parseNewTask(body);
    const provider = run.provider ?? (providerId === null ? agents.default : agents.get(providerId));
    const given = launchOptions(launch);
    if (Object.keys(given).length > 0 && !provider.takesLaunchOptions) throw new ActionError(400, `${provider.label} can't be started as a lead or a worker`);
    const settings = provider.takesLaunchOptions && !given.settings ? await defaultSettings() : null;
    const options = settings ? { ...given, settings } : given;
    // Settings › Agents › Most agents running at once (see agent-limit.js), before any worktree is made.
    await limit.check();
    const { repo, branch, path } = await placeFor(mainPath, chosen, prompt);
    if (exists(path)) throw new ActionError(409, `${path} already exists`);
    const window = windowNameFor(basename(path));
    if (await tmux.hasWindow(TASK_SESSION, window)) throw new ActionError(409, `The ${TASK_SESSION} tmux session already has a window named ${window}`);
    await checkBase(repo, base);

    await addWorktree(mainPath, path, branch, base);
    const started = await startAgent(provider, mainPath, path, window, prompt, options, run.tags);
    track(provider, path, started);
    return { path, branch, session: TASK_SESSION, window, provider: provider.id };
  }

  /** Watched until its session shows up (it may first ask whether to trust the folder, or quit), or, with none, while it starts. */
  function track(provider, path, started) {
    starts.track({ path, place: started.place, pane: started.pane, command: provider.command, ...(provider.hasSession === false ? { session: false } : {}) });
  }

  /**
   * Start `run.provider` (a program switchyard names, as in startTask) again in a worktree that's already there: a
   * Pydantic AI lead whose window has ended. `run.replace` is its old window ({ window, running }, see lead-windows.js):
   * refused while it still runs, else closed first. `body.path` comes from switchyard (the task's own worktree).
   */
  async function runInWorktree(body, launch = {}, run = {}) {
    const { path, prompt } = body;
    const { provider, tags, replace } = run;
    if (!provider) throw new Error('runInWorktree needs the program to run');
    if (replace?.running) throw new ActionError(409, `It's still running in the ${replace.place} tmux window; end it there first`);
    if (!exists(path)) throw new ActionError(404, `${path} isn't there any more`);
    await limit.check();
    if (replace) await tmux.killWindow(replace.window);
    const window = await freeWindowName(tmux, path);
    const command = provider.launchCommand(prompt, launchOptions(launch));
    const started = await runInWindow(tmux, { name: window, cwd: path, command, prompt, tags });
    track(provider, path, started);
    return { path, session: TASK_SESSION, window, provider: provider.id };
  }

  return { startTask, makeWorktree, runInWorktree };
}
