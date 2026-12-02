import { ActionError } from '../errors.js';
import { errorReply } from '../http-errors.js';
import { ghUsage } from '../gh.js';
import { worktreeHubTasks } from '../task-links.js';
import { withWorktreeReviews } from '../review.js';
import { conditionalState } from '../state-etag.js';
import { builtFile } from '../built-pages.js';
import { sendJson, sendActionError, sendConditional, sendThemeBoot, sendBuilt } from './respond.js';
import { handlePost } from './post-routes.js';
import { navFor, agentsPayload, tasksPayload, hubPayload, githubRepoChoices } from './payloads.js';
import { streamAgents, streamGraph, streamPrs, streamTerminal } from './streams.js';
import { log } from '../log.js';

// The HTTP handler: refuses other hosts, then sends each request to its POST action, stream or GET answer.
// server.js builds the services it's given; tests give it stand-ins (see test/http-handler.test.js).

// Loopback only: the API exposes local paths and agent prompts.
export const HOST = '127.0.0.1';

// Rejecting other Host headers blocks DNS-rebinding pages from reading the API.
const ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

function isAllowedHost(hostHeader) {
  if (!hostHeader) return false;
  return ALLOWED_HOSTNAMES.has(hostHeader.replace(/:\d+$/, ''));
}

async function sendGraph(res, url, { sessionGraphs }) {
  try {
    return sendJson(res, 200, { success: true, data: await sessionGraphs.snapshot(url.searchParams.get('session')) });
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
}

/**
 * A waiting prompt in full, for the review pane. A GET, so the Origin check
 * doesn't apply; other sites can't read the answer, and the Host check stops
 * DNS rebinding, as for the rest of the API.
 */
async function sendApprovalDetail(res, url, { approvals }) {
  try {
    return sendJson(res, 200, { success: true, data: await approvals.detail(url.searchParams.get('id')) });
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
}

export function createHandler(services) {
  const { stateService, prService } = services;
  return async (req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    try {
      if (!isAllowedHost(req.headers.host)) return sendJson(res, 403, { success: false, error: 'Forbidden host' });
      // A lead's Claude, with its token; it refuses browsers itself (see mcp-endpoint.js).
      if (url.pathname === '/mcp') return await services.mcpEndpoint.handle(req, res);
      if (req.method === 'POST') return await handlePost(req, res, url, services);
      if (req.method !== 'GET') return sendJson(res, 405, { success: false, error: 'Method not allowed' });
      const force = url.searchParams.get('refresh') === '1';
      if (url.pathname === '/api/state') {
        prService.markActive();
        const [data, hubTasks] = await Promise.all([stateService.getState({ force }), services.taskHub.list().catch((error) => { log.warn('reading your tasks', error); return []; })]);
        // Each worktree's task, or whether one can be made from it (a long-lived branch needs a session to save).
        const linked = worktreeHubTasks(data.repos, hubTasks).map((repo) => ({
          ...repo, worktrees: repo.worktrees.map((w) => ({ ...w, canMakeTask: services.taskSources.canMake(w) })),
        }));
        // Each worktree's latest review (see review.js), the reviewer's session apart from the worktree's own.
        const reviews = await services.reviews.forWorktrees(linked).catch((error) => { log.warn('reading the worktrees\' reviews', error); return {}; });
        const repos = withWorktreeReviews(linked, reviews);
        // A page that already has this version is told so, not sent it all again (see state-etag.js).
        const answer = conditionalState(req.headers['if-none-match'], { ...data, repos, nav: await navFor(services), capabilities: services.capabilities });
        return sendConditional(res, answer);
      }
      if (url.pathname === '/api/agents') {
        return sendJson(res, 200, { success: true, data: await agentsPayload(services, await stateService.getSessions({ force })) });
      }
      if (url.pathname === '/api/nav') {
        return sendJson(res, 200, { success: true, data: await navFor(services) });
      }
      if (url.pathname === '/api/agents/stream') return await streamAgents(req, res, services);
      if (url.pathname === '/api/agents/graph') return await sendGraph(res, url, services);
      if (url.pathname === '/api/agents/graph/stream') return await streamGraph(req, res, url, services);
      if (url.pathname === '/api/prs/stream') return await streamPrs(req, res, services);
      if (url.pathname === '/api/terminal/live') return await streamTerminal(req, res, url, services);
      if (url.pathname === '/api/approvals/detail') return await sendApprovalDetail(res, url, services);
      if (url.pathname === '/api/settings') {
        return sendJson(res, 200, { success: true, data: { ...services.settingsService.view(), nav: await navFor(services) } });
      }
      if (url.pathname === '/api/github/usage') {
        return sendJson(res, 200, { success: true, data: ghUsage.summary() });
      }
      if (url.pathname === '/api/settings/github-repos') {
        return sendJson(res, 200, { success: true, data: await githubRepoChoices(services) });
      }
      if (url.pathname === '/api/task-tools') {
        return sendJson(res, 200, { success: true, data: { ...(await services.taskTools.sources()), nav: await navFor(services) } });
      }
      if (url.pathname === '/api/hub/ticket') {
        try {
          return sendJson(res, 200, { success: true, data: await services.ticketDetails.get(url.searchParams.get('url')) });
        } catch (error) {
          if (error instanceof ActionError) return sendActionError(res, error);
          throw error;
        }
      }
      if (url.pathname === '/api/hub/tasks/draft') {
        const from = url.searchParams.has('session') ? { sessionId: url.searchParams.get('session') } : { worktree: url.searchParams.get('worktree') };
        return sendJson(res, 200, { success: true, data: await services.taskSources.draft(from) });
      }
      if (url.pathname === '/api/hub/tasks') {
        return sendJson(res, 200, { success: true, data: { ...(await hubPayload(services, { force })), nav: await navFor(services) } });
      }
      if (url.pathname === '/api/task-tools/tickets') {
        // Add from ▾: one tracker's open tickets assigned to you.
        const tool = url.searchParams.get('tool');
        const ticketsOf = { clickup: () => services.taskTools.tasks({ force }), github: () => services.githubIssues.assigned({ force }) };
        if (!ticketsOf[tool]) return sendJson(res, 400, { success: false, error: 'Unknown tracker' });
        return sendJson(res, 200, { success: true, data: await ticketsOf[tool]() });
      }
      if (url.pathname === '/api/task-tools/tasks') {
        return sendJson(res, 200, { success: true, data: await tasksPayload(services, { force }) });
      }
      if (url.pathname === '/api/prs') {
        const data = await prService.getPrs({ force });
        return sendJson(res, 200, { success: true, data: { ...data, nav: await navFor(services, { prs: data }), capabilities: services.capabilities } });
      }
      if (url.pathname === '/theme-boot.js') return await sendThemeBoot(res, services.settingsService);
      const built = builtFile(url.pathname);
      if (built) return await sendBuilt(res, built);
      return sendJson(res, 404, { success: false, error: 'Not found' });
    } catch (error) {
      const { status, body } = errorReply(error, { label: req.url });
      return sendJson(res, status, body);
    }
  };
}
