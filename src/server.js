import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClaudeProvider } from './agents/claude.js';
import { createAgentProviders } from './agents/providers.js';
import { createSwrCache } from './cache.js';
import { CONFIG_FILE, loadConfig } from './config.js';
import { createLiveConfig } from './live-config.js';
import { createSettingsService, createSettingsStore } from './settings-file.js';
import { createSessionGraphs } from './session-graphs.js';
import { createActionService } from './actions.js';
import { createAgentFeed, watchFolder } from './agent-feed.js';
import { createApprovalBroker } from './approvals.js';
import { isHookInstalled, readClaudeSettings } from './claude-hook.js';
import { createSessionEvents, createSessionSettings } from './session-events.js';
import { buildLocalIndex, createPrService, githubRepos } from './prs.js';
import { resolveTerminalApp } from './settings.js';
import { createSessionRemoval } from './session-removal.js';
import { createStateService } from './state.js';
import { createTaskCleanup } from './task-cleanup.js';
import { SWEEP_MS, createDoneTaskSweep } from './done-task-sweep.js';
import { createTaskService } from './tasks.js';
import { createTaskStarts } from './task-starts.js';
import { CLICKUP_API, createClickUp } from './clickup.js';
import { createTaskTools } from './task-tools.js';
import { createTaskHub } from './task-hub.js';
import { createHubStarter } from './hub-start.js';
import { createPydanticLead } from './pydantic-lead.js';
import { createCodexLead } from './codex-lead.js';
import { deleteHubTask } from './hub-actions.js';
import { createLeadAccess } from './lead-access.js';
import { createLeadTools } from './lead-tools.js';
import { createLeadNotes } from './lead-notes.js';
import { createMcpEndpoint } from './mcp-endpoint.js';
import { createWorkerLaunch } from './worker-launch.js';
import { countAgents, createAgentLimit } from './agent-limit.js';
import { createLeadWindows } from './lead-windows.js';
import { createReviews } from './review.js';
import { PR_REVIEW_SWEEP_MS, createPrReviews } from './pr-review.js';
import { defaultStoreDir } from './json-store.js';
import { createChecks } from './checks.js';
import { createCheckTriggers } from './check-triggers.js';
import { createStatusTracker } from './status-tracker.js';
import { createTicketDetails } from './ticket-details.js';
import { createGithubIssues } from './github-issues.js';
import { createTaskSources } from './task-sources.js';
import { createCleanupService } from './cleanup.js';
import { createLeftoverService } from './worktree-leftovers.js';
import { createLiveTerminals } from './live-terminal.js';
import { canReadScreen, createTerminal } from './terminal.js';
import { createTmux, ownSocket } from './tmux.js';
import { agentsPayload } from './http/payloads.js';
import { HOST, createHandler } from './http/handler.js';
import { log } from './log.js';
import { messageOf } from './errors.js';
import { watchTeams } from './agents/claude-teams.js';
import { createTeamEvents } from './team-events.js';

// How often to re-read Claude Code's settings for whether the approvals hook is installed.
const HOOK_CHECK_MS = 10_000;

/** The text a session's host shows: its tmux pane, or its iTerm tab; null for a host whose screen can't be read. */
function screenReader(tmux, terminalFor = (app) => createTerminal({ app })) {
  return (host) => {
    if (host.kind === 'tmux') return tmux.at(host.socket ?? null).screenText(host.pane);
    if (host.kind === 'terminal' && host.tty && canReadScreen(host.app)) return terminalFor(host.app).screen(host.tty);
    return null;
  };
}

/** Whether Claude Code's settings send permission prompts here, re-read at most every HOOK_CHECK_MS. */
function createHookCheck({ claudeDir, port }) {
  let checked = { at: 0, installed: false };
  return async () => {
    if (Date.now() - checked.at < HOOK_CHECK_MS) return checked.installed;
    const settings = await readClaudeSettings(join(claudeDir, 'settings.json')).catch((error) => { log.warn("reading Claude Code's settings", error); return {}; });
    checked = { at: Date.now(), installed: isHookInstalled(settings, port) };
    return checked.installed;
  };
}

function loadConfigOrExit() {
  try {
    return loadConfig();
  } catch (error) {
    process.stderr.write(`switchyard: ${messageOf(error)}\n`);
    process.exit(1);
  }
}

/** Remove the lead and worker files of tasks that aren't open: closed or deleted before this was done as they closed. */
async function clearClosedTaskFiles({ taskHub, taskFiles }) {
  const open = new Set((await taskHub.list()).filter((task) => !task.closedAs).map((task) => task.id));
  await Promise.all(taskFiles.map((files) => files.keepOnly(open)));
}

/**
 * A terminal that follows the Settings page: actions hold this one, and it
 * passes each call to the app chosen now.
 */
function followingTerminal(config) {
  let current = createTerminal({ app: resolveTerminalApp(config.settings.terminal.app) });
  config.onChange(({ settings }) => {
    current = createTerminal({ app: resolveTerminalApp(settings.terminal.app) });
  });
  return /** @type {ReturnType<typeof createTerminal>} */ (new Proxy({}, { get: (_, key) => current[key] }));
}

async function main() {
  const config = createLiveConfig(loadConfigOrExit());
  const cache = createSwrCache();
  // switchyard's tmux windows run on a server of its own, in its own folder (see ownSocket).
  const storeDir = defaultStoreDir();
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const tmux = createTmux({ socket: ownSocket(storeDir) });
  // The board reuses the PR sync's details for your PRs; the sync is created just below.
  /** @type {ReturnType<typeof createPrService>} Made below: the callbacks that use it run once it is. */
  let prService;
  // Ended sessions deleted from the Agents page; it reads the sessions view, made just below.
  const sessionRemoval = createSessionRemoval({
    claudeDir: config.claudeDir,
    getState: () => stateService.getSessions(),
    keepForMs: () => config.settings.agents.endedHistoryMs,
    onChange: () => {
      stateService.sessionsRemoved();
      agentFeed.changed();
    },
  });
  // How each session switchyard starts ended its last turn, as its hooks report it (see session-events.js).
  const sessionEvents = createSessionEvents({
    dir: defaultStoreDir(),
    onChange: () => {
      stateService.sessionsRemoved();
      agentFeed.changed();
      reviewsMayHaveMoved();
    },
  });
  sessionEvents.load().catch((error) => log.warn('reading session events', error));
  // What agent teams' hooks tell of their tasks and teammates (see team-events.js), shown under each lead.
  const teamEvents = createTeamEvents({ onChange: () => agentFeed.changed() });
  // Made below; a session changing tells open PR pages when it may be a review agent's (see pr-review.js).
  /** @type {ReturnType<typeof createPrReviews>} Made below: the callbacks that use it run once it is. */
  let prReviews;
  const reviewsMayHaveMoved = () => {
    if (prReviews?.any()) prService.reviewsChanged();
  };
  const sessionSettings = createSessionSettings({ dir: defaultStoreDir(), port: config.port });
  // The agent CLIs switchyard runs and watches; Claude Code for now, more can be added alongside it.
  // Settings › Agent providers choose the default, turn providers off, and say how each runs; read each time, so saves apply at once.
  const agents = createAgentProviders([
    createClaudeProvider({
      claudeDir: config.claudeDir, listTmuxPanes: tmux.listAllPanes, readScreen: screenReader(tmux), settings: () => config.settings.providers.claude, sessionEvents,
    }),
  ], { settings: () => config.settings.providers });
  // Made here, not inside the state service, so checks can hear its commits too (see check-triggers.js).
  const statusTracker = createStatusTracker();
  const stateService = createStateService({
    statusTracker,
    config,
    hiddenSessions: sessionRemoval.hidden,
    agents,
    cache,
    prSnapshot: () => prService?.syncSnapshot() ?? null,
  });
  prService = createPrService({
    settings: config.settings,
    getLocalIndex: () => stateService.getLocal().then(buildLocalIndex),
    getGithubRepos: () => stateService.getLocal().then(githubRepos),
    agentReviews: () => stateService.getSessions().then((s) => prReviews.forPage(s.repos)),
  });
  const terminal = followingTerminal(config);
  // Actions only need sessions and worktree paths, so they read the fast sessions view.
  const sessionsView = { getState: stateService.getSessions };
  // Checked once: install tmux, then restart switchyard to get New task and tmux resumes.
  const tmuxInstalled = await tmux.isInstalled();
  // The windows of leads with no session (Pydantic AI, Codex), found by the task id they're tagged with.
  const leadWindows = createLeadWindows({ tmux });
  // Settings › Agents › Most agents running at once: the running sessions, starts still on their way, and those leads.
  const agentLimit = createAgentLimit({
    maxRunning: () => config.settings.agents.maxRunning,
    countRunning: async () => {
      const [{ liveSessions }, leads] = await Promise.all([stateService.getSessions({ force: true }), leadWindows.running()]);
      return countAgents({ liveSessions, starts: taskStarts.list(liveSessions), leads });
    },
  });
  const actions = createActionService({
    stateService: sessionsView, agents, terminal, tmux, useTmux: tmuxInstalled, limit: agentLimit, defaultSettings: sessionSettings.file,
  });
  const taskStarts = createTaskStarts({
    tmux,
    onChange: () => {
      agentFeed.changed();
      reviewsMayHaveMoved();
    },
  });
  const tasks = createTaskService({
    stateService: sessionsView, tmux, agents, starts: taskStarts, limit: agentLimit, defaultSettings: sessionSettings.file,
  });
  const liveTerminals = createLiveTerminals({ actions, tmux });
  // The full state: Clean up needs PR data, which the sessions view leaves out.
  const cleanup = createCleanupService({ stateService });
  const leftovers = createLeftoverService({ stateService, config });
  const capabilities = { terminal: terminal.app, editorScheme: config.settings.editor.urlScheme, tmux: tmuxInstalled };
  const approvals = createApprovalBroker({
    onChange: () => {
      agentFeed.changed();
      reviewsMayHaveMoved();
    },
  });
  const hookInstalled = createHookCheck(config);
  // SWITCHYARD_CLICKUP_API points at a stand-in ClickUp, for the screenshots' made-up tasks.
  const clickupApi = process.env.SWITCHYARD_CLICKUP_API ?? CLICKUP_API;
  const githubIssues = createGithubIssues({ issueRepos: () => config.settings.github.issueRepos });
  const taskTools = createTaskTools({ clickupFor: (token) => createClickUp({ token, baseUrl: clickupApi }), github: githubIssues });
  // A task saved (a subtask closed, say) can move a worker's state, which a lead may be waiting on.
  const taskHub = createTaskHub({ onChange: () => agentFeed.changed() });
  const ticketDetails = createTicketDetails({ taskTools, github: githubIssues });
  const freshRepos = () => stateService.getSessions({ force: true }).then((s) => s.repos);
  // Start as lead: Claude gets switchyard's MCP server, with a token for its own task's workers.
  // Settings › Workers are read as each lead or worker starts, so a saved change applies to the next one.
  const leadAccess = createLeadAccess({ dir: defaultStoreDir(), port: config.port, withHooks: sessionSettings.withHooks });
  const workerLaunch = createWorkerLaunch({ dir: defaultStoreDir(), withHooks: sessionSettings.withHooks });
  const hubStarter = createHubStarter({
    taskHub,
    newTask: tasks,
    rediscover: stateService.rediscover,
    getRepos: freshRepos,
    writeLeadConfig: (id, options) => leadAccess.writeConfig(id, options),
    prepareWorker: (id) => workerLaunch.prepare(id, config.settings.workers),
    harnessLeads: {
      // Start ▾ › Lead with Pydantic AI: on the model Settings › Leads names, read as each lead starts.
      'pydantic-ai': createPydanticLead({ settings: () => config.settings.leads }),
      // Start ▾ › Lead with Codex: Codex as you have it set up, given switchyard's MCP server for the run.
      codex: createCodexLead({ port: config.port }),
    },
    leadWindows,
  });
  // Review: a read-only reviewer on a task's worktree, its verdict read back from its transcript (see review.js).
  // `checks` is made below; reviews and leads only need it once asked.
  const reviews = createReviews({
    taskHub,
    tmux,
    provider: () => agents.default,
    getRepos: freshRepos,
    checkResults: (options) => checks.results(options),
    readSession: async (cwd, sessionId) => (agents.default.readSession ? agents.default.readSession(cwd, sessionId) : null),
    // The instructions every review agent follows (Settings › Review Agent Configuration).
    instructions: () => config.settings.prReview.instructions,
    // How each review agent starts (Settings › Workers): its permission mode and the tools it may use without asking.
    workers: () => config.settings.workers,
    dir: defaultStoreDir(),
    starts: taskStarts,
    limit: agentLimit,
    withHooks: sessionSettings.withHooks,
  });
  // PR review: a read-only reviewer in its own checkout of a PR awaiting your review (see pr-review.js).
  prReviews = createPrReviews({
    getRepos: freshRepos,
    tmux,
    provider: () => agents.default,
    readReply: async (cwd, sessionId) => (agents.default.readReply ? agents.default.readReply(cwd, sessionId) : null),
    instructions: () => config.settings.prReview.instructions,
    // How each review agent starts (Settings › Workers): its permission mode and the tools it may use without asking.
    workers: () => config.settings.workers,
    dir: defaultStoreDir(),
    endSession: actions.endSession,
    starts: taskStarts,
    limit: agentLimit,
    withHooks: sessionSettings.withHooks,
    rediscover: stateService.rediscover,
  });
  const leadTools = createLeadTools({
    taskHub, hubStarter, getRepos: freshRepos, actions, checkResults: (options) => checks.results(options), reviewStatus: reviews.status,
    // Every change the Agents page hears of, a waiting lead hears too (see worker-wait.js).
    watchChanges: (listener) => agentFeed.watch(listener),
    startChecks: (body) => checks.start(body),
    // A worker's permission prompts, which Settings › Workers may let its lead answer.
    approvals, promptsTo: () => config.settings.workers.promptsTo,
  });
  const mcpEndpoint = createMcpEndpoint({ leadFrom: leadAccess.leadFrom, toolsFor: leadTools.forLead });
  // A Claude lead is told in its session when a worker needs the user, finishes its turn or stops (see lead-notes.js).
  const leadNotes = createLeadNotes({
    taskHub, leadTools, replyToSession: (body) => actions.replyToSession(body), watchChanges: (listener) => agentFeed.watch(listener),
  });
  const taskSources = createTaskSources({
    claudeDir: config.claudeDir, getState: stateService.getSessions, isLongLivedBranch: (branch) => config.settings.git.isLongLivedBranch(branch),
  });
  const settingsService = createSettingsService({
    store: createSettingsStore({ path: CONFIG_FILE }),
    live: config,
    onSaved: async () => {
      await stateService.settingsChanged();
      agentFeed.changed();
      // Turning on "Delete done tasks", or shortening its days, applies now rather than within the hour.
      sweepDoneTasks();
    },
  });
  // Fresh sessions (PR states as the last full scan saw them), so the sessions to end are the ones running now.
  const taskCleanup = createTaskCleanup({
    getState: () => stateService.getSessions({ force: true }),
    getSessions: () => stateService.getSessions({ force: true }),
    endSession: actions.endSession,
    forgetSessions: sessionRemoval.forget,
  });
  const checks = createChecks({
    settings: () => config.settings.checks,
    getState: () => stateService.getSessions({ force: true }),
    changeMark: (path) => statusTracker.changeMark(path),
    // A check starting or finishing is news to a lead waiting on its workers (see worker-wait.js).
    onChange: () => agentFeed.changed(),
  });
  const sessionGraphs = createSessionGraphs({ claudeDir: config.claudeDir, home: homedir() });
  const services = {
    sessionGraphs, sessionRemoval, taskCleanup, checks, stateService, prService, actions, tasks, taskStarts, taskTools, taskHub, taskSources, hubStarter, ticketDetails, githubIssues, liveTerminals, cleanup, leftovers, approvals, hookInstalled, capabilities, settingsService, mcpEndpoint, reviews, prReviews, sessionEvents, teamEvents, port: config.port,
    // The files a lead's or worker's Claude starts with, removed when their task closes (see task-files.js).
    taskFiles: [leadAccess.files, workerLaunch.files],
    leadConfigs: () => leadAccess.configPaths(),
    // Each task a lead switchyard runs itself leads (Pydantic AI, Codex): which, and whether it still runs in its
    // window, so the page offers Restart lead.
    harnessLeads: async () => {
      const [led, windows] = await Promise.all([leadAccess.harnessLeads(), leadWindows.list()]);
      return new Map([...led].map(([id, harness]) => [id, { harness, running: windows.get(id)?.running ?? false }]));
    },
  };
  const logError = (label) => (error) => log.warn(label, error);
  const doneTaskSweep = createDoneTaskSweep({
    taskHub,
    getSessions: () => stateService.getSessions(),
    settings: () => config.settings.tasks,
    deleteTask: (id) => deleteHubTask(services, { id }),
  });
  function sweepDoneTasks() {
    doneTaskSweep.run()
      .then(({ errors }) => errors.forEach((message) => log.warn('deleting a done task', message)))
      .catch(logError('deleting done tasks'));
  }
  setInterval(sweepDoneTasks, SWEEP_MS).unref();
  const agentFeed = createAgentFeed({
    load: () => stateService.refreshSessions().then((data) => agentsPayload(services, data)),
    onError: logError('agent update'),
  });
  // A saved terminal app or editor reaches the pages with the next data they load.
  config.onChange(({ settings }) => {
    capabilities.terminal = terminal.app;
    capabilities.editorScheme = settings.editor.urlScheme;
  });
  watchFolder(join(config.claudeDir, 'sessions'), () => {
    agentFeed.changed();
    reviewsMayHaveMoved();
  }, { onError: logError('watching Claude sessions') });
  // A team starting, a teammate joining or a team ending doesn't touch the session registry (see claude-teams.js).
  watchTeams(config.claudeDir, () => agentFeed.changed(), { onError: logError('watching Claude agent teams') });
  // A PR merged or closed takes its review checkout with it.
  function sweepPrReviews() {
    prReviews.sweep()
      .then(({ removed, errors }) => {
        errors.forEach((message) => log.warn('removing a PR review', message));
        if (removed.length > 0) prService.reviewsChanged();
      })
      .catch(logError('removing PR reviews'));
  }
  setInterval(sweepPrReviews, PR_REVIEW_SWEEP_MS).unref();
  prReviews.load().catch(logError('reading PR reviews'));

  // Checks that run by themselves hear turns end from the agent feed and commits from the status tracker;
  // the feed is only followed while some check runs by itself, so otherwise this costs nothing.
  const checkTriggers = createCheckTriggers({ checks, listTasks: () => taskHub.list() });
  statusTracker.onRefsChanged((mainPath) => {
    if (checks.watchedRepos().length > 0) checkTriggers.refsChanged(mainPath);
  });
  /** @type {(() => void) | null} */
  let stopFollowing = null;
  const followForChecks = () => {
    const wanted = checks.watchedRepos().length > 0;
    if (wanted && !stopFollowing) {
      stopFollowing = agentFeed.subscribe(checkTriggers.seen);
      // A first look, so the next turn's end or commit is noticed.
      stateService.getSessions().then(checkTriggers.seen, logError('looking at worktrees for checks'));
    } else if (!wanted && stopFollowing) {
      stopFollowing();
      stopFollowing = null;
    }
  };
  followForChecks();
  config.onChange(followForChecks);
  createServer(createHandler({ ...services, agentFeed })).listen(config.port, HOST, () => {
    process.stdout.write(`switchyard: http://localhost:${config.port}  (roots: ${config.roots.join(', ')})\n`);
    // Warm the cache so the first page load is quick.
    stateService.getState().catch(logError('the first scan of your worktrees'));
    prService.getPrs().catch(logError('the first load of your PRs'));
    prService.start();
    leadNotes.start();
    // After the first scan has found the worktrees, so a task's work is known before it's put away.
    setTimeout(sweepDoneTasks, 60_000).unref();
    setTimeout(sweepPrReviews, 60_000).unref();
    // ClickUp takes seconds to list tasks, so the Tasks page's first visit finds them ready.
    taskTools.tasks().catch(logError('the first load of your ClickUp tasks'));
    clearClosedTaskFiles(services).catch(logError("removing closed tasks' lead and worker files"));
  });
}

main().catch((error) => {
  log.fault('starting', error);
  process.exit(1);
});
