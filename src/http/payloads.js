import { navCounts } from '../nav.js';
import { withReviews } from '../review.js';
import { repoChoices } from '../github-issues.js';
import { linkHubTasks, linkTasks, sessionHubTasks, tagWorktrees, taskForBranch } from '../task-links.js';
import { log } from '../log.js';
import { withActivity } from '../../shared/agent-teams.ts';

// What the pages' GETs and streams carry beyond a service's own answer: the header badges and each page's extras.

// Badges are a convenience: a page never waits longer than this for one (e.g. the first GitHub load).
const NAV_WAIT_MS = 500;

/** Resolves to the promise's value, or null if it fails or takes longer than `ms`. */
function within(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise.catch(() => null), timeout]).finally(() => clearTimeout(timer));
}

/**
 * Header badge counts, added to every page's data so the current page's badges are as fresh as the page.
 * @param {{ stateService, prService }} services
 * @param {{ state?: object, prs?: object }} [ready] Data the caller already has.
 */
export async function navFor({ stateService, prService }, { state, prs } = {}) {
  const [sessions, prPage] = await Promise.all([
    state ?? within(stateService.getSessions(), NAV_WAIT_MS),
    prs ?? within(prService.forBadges(), NAV_WAIT_MS),
  ]);
  return navCounts({ state: sessions, prs: prPage });
}

/** The Agents page's data: sessions plus the prompts waiting to be answered and the badges. */
export async function agentsPayload(services, data) {
  services.approvals.reconcile(data);
  // Each session's ClickUp task, by its branch, from the tasks already fetched: never a wait on ClickUp.
  const tasks = services.taskTools.cachedTasks();
  // Each session's own task (from the Tasks page); a row without one offers to make it.
  const hubTasks = sessionHubTasks(await services.taskHub.list().catch((error) => { log.warn('reading your tasks', error); return []; }), data);
  const withHubTask = (session) => ({ ...session, hubTask: hubTasks[session.sessionId] ?? null });
  // A lead's team with what its hooks told: its tasks, and which teammates are working.
  const withTeamActivity = (session) => (session.team ? { ...session, team: withActivity(session.team, services.teamEvents.get(session.sessionId)) } : session);
  return {
    ...data,
    repos: tagWorktrees(data.repos, tasks),
    liveSessions: data.liveSessions.map((session) => withTeamActivity(withHubTask(session))),
    endedSessions: data.endedSessions.map((session) => ({ ...withHubTask(session), task: taskForBranch(tasks, session.branch) })),
    approvals: services.approvals.pending(),
    // Tasks from New task whose session hasn't shown up: asking to trust the folder, or quit.
    taskStarts: services.taskStarts.list(data.liveSessions),
    nav: await navFor(services, { state: data }),
    capabilities: { ...services.capabilities, approvalsHook: await services.hookInstalled() },
  };
}

/** Your tasks, each with the worktrees working on it (their PRs and sessions), and what the page's buttons can do. */
export async function tasksPayload({ taskTools, stateService, capabilities }, { force }) {
  const [result, sessions] = await Promise.all([
    taskTools.tasks({ force }),
    // Without the local picture the tasks still show, just unlinked.
    stateService.getSessions().catch((error) => {
      log.warn('linking tasks to worktrees', error);
      return { repos: [] };
    }),
  ]);
  return { ...result, tasks: linkTasks(result.tasks, sessions.repos), capabilities };
}

/** Your own tasks, each with the worktrees working on it (their PRs and sessions), and what the page's buttons can do. */
export async function hubPayload({
  taskHub, taskCleanup, stateService, approvals, taskStarts, capabilities, checks, reviews, leadConfigs, harnessLeads,
}, { force }) {
  const [tasks, sessions, configs, harnessLed] = await Promise.all([
    taskHub.list(),
    // Rebuilt for each poll (no git status or GitHub calls, so it's quick): a cached copy would be a poll behind,
    // say a PR that came in since. Refresh rescans everything. Without the local picture the tasks still show, with no work.
    (force ? stateService.getSessions({ force }) : stateService.refreshSessions()).catch((error) => {
      log.warn('linking tasks to worktrees', error);
      return { repos: [] };
    }),
    leadConfigs(),
    // The tasks a lead switchyard runs itself leads (Pydantic AI, Codex), and whether each still runs (see lead-windows.js).
    harnessLeads(),
  ]);
  return {
    // Each work line with its latest review (see review.js), the reviewer's session apart from the work's own.
    // And a lead's config file (see lead-access.js): its path, for a lead you run yourself; never what's in it.
    tasks: withReviews(linkHubTasks(tasks, sessions.repos), await reviews.forTasks(tasks, sessions.liveSessions ?? []))
      .map((task) => ({ ...task, leadConfig: configs.get(task.id) ?? null, harnessLead: harnessLed.get(task.id) ?? null })),
    // For Start ▾: the repos a task can be started in.
    repos: sessions.repos.map((repo) => ({ name: repo.name, mainPath: repo.mainPath })),
    // For the work's controls (Allow/Deny), and for tasks just started: asking to trust the folder, or quit.
    approvals: approvals.pending(),
    taskStarts: taskStarts.list(sessions.liveSessions ?? []),
    // Worktrees closed tasks left with changes or unmerged commits, waiting for Keep or Delete.
    worktreeChoices: taskCleanup.pending(),
    // Run check: each worktree's latest results (see checks.js), and each repo's check names.
    checks: await checks.results({ repos: sessions.repos }),
    checkNames: checks.names(),
    capabilities,
    checkedAt: Date.now(),
  };
}

/** The repos Settings offers for the GitHub issues list: those your issues are in, and those in your folders. */
export async function githubRepoChoices({ githubIssues, stateService, settingsService }) {
  const [assigned, sessions] = await Promise.all([githubIssues.allAssigned(), stateService.getSessions()]);
  const chosen = settingsService.view().values.github.issueRepos;
  return {
    connected: assigned.connected,
    error: assigned.error ?? null,
    repos: repoChoices(assigned.tasks, sessions.repos.map((repo) => repo.github), chosen),
  };
}
