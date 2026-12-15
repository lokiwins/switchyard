import { HOOK_PATH } from '../claude-hook.js';
import { EVENTS_PATH } from '../session-events.js';
import { ActionError } from '../errors.js';
import { chooseWorktree, closeHubTask, createHubTask, deleteHubTask } from '../hub-actions.js';
import { readJsonBody } from '../http-body.js';
import { ACTION_BODIES, HOOK_BODY, checkBody } from '../../shared/actions.ts';
import { SECURITY_HEADERS, sendJson, sendActionError } from './respond.js';

// The POSTs: the page's actions (same-origin JSON only) and the hooks Claude Code sends (never from a browser).

// Room for the longest field an action takes (Settings' PR review instructions, 20,000 characters,
// with the rest of the form) at 4 bytes a character; it only bounds what one request can make the server hold.
const MAX_BODY_BYTES = 128 * 1024;

// A hook payload carries the whole tool input, e.g. a file Claude wants to write. A bigger one
// is refused, which leaves that prompt to the terminal.
const MAX_HOOK_BODY_BYTES = 256 * 1024;

/** The request's JSON body, if it has the shape `schema` describes (see shared/actions.ts); a 400 saying what's wrong if not. */
async function readBody(req, maxBytes, schema) {
  const { data, problem } = checkBody(schema, await readJsonBody(req, maxBytes));
  if (problem !== null) throw new ActionError(400, problem);
  return data;
}

// Browsers send Origin on cross-site POSTs, and a custom JSON content type
// forces a CORS preflight we never approve, so other sites cannot trigger actions.
function isSameOriginJson(req, port) {
  const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
  return allowed.has(req.headers.origin) && /^application\/json\b/.test(req.headers['content-type'] ?? '');
}

// A key pressed in a dialog redraws the screen without changing the session's
// status, which is what pushes updates, so the page is sent one once it has.
const SCREEN_REDRAW_MS = 300;

async function answerPrompt({ actions, agentFeed }, body) {
  const result = await actions.answerPrompt(body);
  setTimeout(() => agentFeed?.changed(), SCREEN_REDRAW_MS).unref();
  return result;
}

/** Start or discard a PR's review agent (see pr-review.js); open PR pages hear of it at once. */
async function prReviewAction({ prReviews, prService }, action, body) {
  const result = await prReviews[action](body);
  prService.reviewsChanged();
  return result;
}

/** The page's actions: each path, and what it does with the request's JSON body (its shape is in shared/actions.ts). */
export const POST_ROUTES = {
  '/api/prs/copilot-review': ({ prService }, body) => prService.copilotReview(body),
  '/api/prs/review': (services, body) => prReviewAction(services, 'start', body),
  '/api/prs/review/discard': (services, body) => prReviewAction(services, 'discard', body),
  '/api/approvals/decide': ({ approvals }, body) => approvals.decide(body),
  '/api/terminal/focus': ({ actions }, body) => actions.focusSession(body),
  '/api/settings/save': ({ settingsService }, body) => settingsService.save(body),
  '/api/terminal/show-sessions': ({ actions }) => actions.showTerminalSessions(),
  '/api/terminal/reply': ({ actions }, body) => actions.replyToSession(body),
  '/api/terminal/interrupt': ({ actions }, body) => actions.interruptSession(body),
  '/api/terminal/end': ({ actions }, body) => actions.endSession(body),
  '/api/agents/hide': ({ sessionRemoval }, body) => sessionRemoval.hide(body),
  '/api/agents/unhide': ({ sessionRemoval }, body) => sessionRemoval.unhide(body),
  '/api/agents/trash': ({ sessionRemoval }, body) => sessionRemoval.trash(body),
  '/api/agents/restore': ({ sessionRemoval }, body) => sessionRemoval.restore(body),
  '/api/terminal/answer': answerPrompt,
  '/api/terminal/input': ({ liveTerminals }, body) => liveTerminals.input(body),
  '/api/terminal/resize': ({ liveTerminals }, body) => liveTerminals.resize(body),
  '/api/terminal/ack': ({ liveTerminals }, body) => liveTerminals.ack(body),
  '/api/tasks/new': ({ tasks }, body) => tasks.startTask(body),
  '/api/tasks/trust': ({ taskStarts }, body) => taskStarts.trust(body),
  '/api/worktrees/cleanup': ({ cleanup }, body) => cleanup.cleanUpWorktree(body),
  '/api/worktrees/leftovers/trash': ({ leftovers }, body) => leftovers.removeLeftover(body),
  '/api/terminal/resume': ({ actions }, body) => actions.resumeSession(body),
  '/api/terminal/open': ({ actions }, body) => actions.openWorktree(body),
  '/api/hub/tasks/create': createHubTask,
  '/api/hub/tasks/update': ({ taskHub }, body) => taskHub.update(body),
  '/api/hub/tasks/close': closeHubTask,
  '/api/hub/tasks/reopen': ({ taskHub }, body) => taskHub.reopen(body),
  '/api/hub/tasks/delete': deleteHubTask,
  '/api/hub/tasks/worktree-choice': chooseWorktree,
  '/api/hub/tasks/start': ({ hubStarter }, body) => hubStarter.start(body),
  '/api/hub/tasks/review': ({ reviews }, body) => reviews.start(body),
  '/api/worktrees/review': ({ reviews }, body) => reviews.startWorktree(body),
  '/api/checks/run': ({ checks }, body) => checks.start(body),
  '/api/hub/ticket/status': ({ ticketDetails }, body) => ticketDetails.setStatus(body),
  '/api/task-tools/connect': ({ taskTools }, body) => taskTools.connect(body),
  '/api/task-tools/disconnect': ({ taskTools }, body) => taskTools.disconnect(body),
  '/api/task-tools/workspace': ({ taskTools }, body) => taskTools.chooseWorkspace(body),
};

/**
 * Claude Code's PermissionRequest hook. The response is held until the prompt
 * is answered on the page, answered in the terminal, or Claude gives up; an
 * empty 200 leaves the decision to the terminal. Browsers always send Origin
 * on a POST and Claude Code never does, so a request with one is refused.
 */
async function handleHook(req, res, { approvals }) {
  if (!fromClaudeCode(req)) {
    return sendJson(res, 403, { success: false, error: 'Hook requests come from Claude Code only' });
  }
  // Listen before reading the body, so a hook that disconnects early is never left pending.
  let cancel = () => {};
  let closed = false;
  res.on('close', () => {
    closed = !res.writableEnded;
    if (closed) cancel();
  });
  try {
    const request = approvals.ask(await readBody(req, MAX_HOOK_BODY_BYTES, HOOK_BODY));
    cancel = request.cancel;
    if (closed) cancel();
    const output = await request.decision;
    if (res.destroyed) return undefined;
    if (output) return sendJson(res, 200, output);
    res.writeHead(200, SECURITY_HEADERS);
    return res.end();
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
}

/** A hook only Claude Code sends: JSON, and no Origin, which a browser always sends on a POST. */
const fromClaudeCode = (req) => req.headers.origin === undefined && /^application\/json\b/.test(req.headers['content-type'] ?? '');

/**
 * The session event hooks (see session-events.js) of the sessions switchyard starts: a turn started,
 * finished or failed, or the session ended; and the agent team hooks (see team-events.js), there too and in
 * the user settings when installed. Answered at once with an empty 200, which changes nothing in Claude.
 */
async function handleSessionEvent(req, res, { sessionEvents, teamEvents }) {
  if (!fromClaudeCode(req)) return sendJson(res, 403, { success: false, error: 'Hook requests come from Claude Code only' });
  try {
    const input = await readBody(req, MAX_HOOK_BODY_BYTES, HOOK_BODY);
    await sessionEvents.record(input);
    teamEvents.record(input);
    res.writeHead(200, SECURITY_HEADERS);
    return res.end();
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
}

export async function handlePost(req, res, url, services) {
  if (url.pathname === HOOK_PATH) return handleHook(req, res, services);
  if (url.pathname === EVENTS_PATH) return handleSessionEvent(req, res, services);
  const route = POST_ROUTES[url.pathname];
  if (!route) return sendJson(res, 404, { success: false, error: 'Not found' });
  if (!isSameOriginJson(req, services.port)) return sendJson(res, 403, { success: false, error: 'Cross-origin request refused' });
  try {
    const data = await route(services, await readBody(req, MAX_BODY_BYTES, ACTION_BODIES[url.pathname]));
    return sendJson(res, 200, { success: true, data });
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
}
