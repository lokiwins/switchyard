import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ActionError, messageOf } from './errors.js';
import { readJsonBody } from './http-body.js';
import { WAIT } from './worker-wait.js';
import { MAX_NOTES_CHARS } from '../shared/task-limits.ts';

/*
 * switchyard's MCP server, at /mcp, for a Claude started as a task's lead
 * (see lead-access.js and lead-tools.js). Only that Claude gets in: it
 * sends its lead token, and a browser (anything sending Origin) is turned
 * away, so no web page can reach it, token or not. Stateless: each request
 * gets its own server, bound to the lead its token names.
 */

const VERSION = '1';
// Tool calls are a title and some notes; anything much bigger isn't one.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE = 200;
// As long as a reply typed on the dashboard.
const MAX_MESSAGE = 2000;

const START_WORKER = {
  title: 'Start a worker',
  description: 'Hand part of your task to a worker: another Claude Code session, started on a subtask of your task, in its own worktree on '
    + 'its own branch (branched from your branch when it is in your repo). Say what it should do in the title and notes, as you would brief a '
    + 'colleague: the worker sees only those. Its permission prompts go to the user, not to you. When it is done, merge its branch into yours.',
  inputSchema: z.object({
    title: z.string().trim().min(1).max(MAX_TITLE).describe('What the worker should do, in one line'),
    notes: z.string().max(MAX_NOTES_CHARS).optional().describe('More detail: what to change, what not to touch, how to know it is done'),
    repo: z.string().max(500).optional().describe('The repository to work in, by name; leave out for the one you are working in'),
  }),
};

// Looking, not doing: told to MCP clients, and allowed without asking (see lead-access.js).
const READ_ONLY = { readOnlyHint: true };

const WORKER_STATES = 'not started, working, idle, needs you, stuck, no session, done, dropped';

const LIST_WORKERS = {
  title: 'List workers',
  annotations: READ_ONLY,
  description: `Your workers (the subtasks of your task): each one's state (${WORKER_STATES}), `
    + 'and its worktree, branch and sessions. "needs you" means it waits on the user (a permission prompt, say), not on you.',
};

const WORKER_ID = z.string().regex(/^sy-[a-z0-9]{6}$/).describe('The worker\'s id, from list_workers or start_worker');

const WORKER_STATUS = {
  title: 'Worker status',
  annotations: READ_ONLY,
  description: 'One worker in detail: its state; each session\'s last reply and current activity; its commits not on your branch, '
    + 'what they change, and what is not committed yet; its check results; and its latest review, if the user asked for one (reviewing, needs you, '
    + 'approve, changes, clarify or no verdict, with the reviewer\'s report). Use it to decide whether a worker is done, stuck or needs a nudge.',
  inputSchema: z.object({ id: WORKER_ID }),
};

const WAIT_FOR_WORKERS = {
  title: 'Wait for workers',
  annotations: READ_ONLY,
  description: 'Wait until one of your workers changes state or its checks finish, instead of calling list_workers again and again. Answers with your workers '
    + 'as list_workers gives them, the ids that changed, and whether the time ran out (timedOut). Anything that changed since switchyard last told you '
    + '(by list_workers, run_checks or a wait) answers at once, so nothing is missed between calls. '
    + `States: ${WORKER_STATES}.`,
  inputSchema: z.object({
    known: z.record(z.string().regex(/^sy-[a-z0-9]{6}$/), z.string().max(40)).optional()
      .describe('The states you last saw, by worker id, if not from switchyard; usually left out'),
    timeoutSeconds: z.number().positive().max(WAIT.maxSeconds).optional()
      .describe(`How long to wait at most, in seconds (default ${WAIT.defaultSeconds}, at most ${WAIT.maxSeconds})`),
  }),
};

const WORKER_REPO = z.string().max(500).optional().describe('The repository, by name; needed only when the worker works in more than one');

const MERGE_WORKER = {
  title: 'Merge a worker',
  description: 'Merge a worker\'s branch into your branch, in your worktree in that repository, with a merge commit naming the worker. '
    + 'Both worktrees must have everything committed (ask the worker to commit first). If the branches conflict, nothing is merged: '
    + 'you get the files that conflict, to hand back to the worker (have it merge your branch into its own and resolve them), then merge again. '
    + 'Use worker_status first to see its commits and check results.',
  inputSchema: z.object({ id: WORKER_ID, repo: WORKER_REPO }),
};

const RUN_CHECKS = {
  title: 'Run checks',
  description: 'Run the repository\'s checks (its tests, lint and so on, as the user set them in Settings › Checks) in a worker\'s worktree: '
    + 'one by name, or all of them in turn. Returns once they start; the results show in worker_status and list_workers, '
    + 'and wait_for_workers answers when they finish.',
  inputSchema: z.object({ id: WORKER_ID, name: z.string().max(100).optional().describe('The check to run; leave out for all'), repo: WORKER_REPO }),
};

const MESSAGE_WORKER = {
  title: 'Message a worker',
  description: 'Type a message into a worker\'s running session, as if the user replied there: one line of plain text. If the worker is busy, '
    + 'it reads it when its turn ends. Refused while the worker shows a question or permission prompt: those are the user\'s to answer.',
  inputSchema: z.object({ id: WORKER_ID, text: z.string().trim().min(1).max(MAX_MESSAGE).describe('The message, one line') }),
};

const END_WORKER = {
  title: 'End a worker',
  description: 'End a worker\'s running session(s). Its worktree, branch and subtask stay, so you can still merge its work; '
    + 'the user closes the subtask from the dashboard.',
  inputSchema: z.object({ id: WORKER_ID }),
};

const ANSWER_WORKER = {
  title: 'Answer a worker\'s permission prompt',
  description: 'Allow or deny the permission prompt a worker waits on: list_workers and worker_status show it as `asks` '
    + '(the tool and what it would do). Only when `asks.leadMayAnswer` is true: Settings › Workers may leave them to the user. '
    + 'The user can answer it too, on the dashboard; whichever answers first counts. A question in its session is the user\'s.',
  inputSchema: z.object({
    id: WORKER_ID,
    allow: z.boolean().describe('true to allow it once, false to deny it'),
    reason: z.string().max(500).optional().describe('When denying: what the worker should do instead, on one line'),
  }),
};

/** @typedef {{ content: { type: 'text', text: string }[], isError?: boolean }} ToolAnswer */

/** @returns {ToolAnswer} */
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

/**
 * A tool's answer, or its refusal in words for the lead to read.
 * @returns {Promise<ToolAnswer>}
 */
async function answer(work) {
  try {
    return text(await work());
  } catch (error) {
    const message = error instanceof ActionError ? error.message : `switchyard could not do that: ${messageOf(error)}`;
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

/**
 * Each tool: its name, how it's described, and what it calls on the lead's tools.
 * `signal` is aborted when the client goes away mid-call.
 * @type {{ name: string, spec: { title: string, description: string, inputSchema?: z.ZodObject, annotations?: { readOnlyHint?: boolean } },
 *   run: (tools, args, signal: AbortSignal) => unknown }[]}
 */
const TOOLS = [
  { name: 'start_worker', spec: START_WORKER, run: (tools, args) => tools.startWorker(args) },
  { name: 'list_workers', spec: LIST_WORKERS, run: (tools) => tools.listWorkers() },
  { name: 'worker_status', spec: WORKER_STATUS, run: (tools, args) => tools.workerStatus(args) },
  { name: 'wait_for_workers', spec: WAIT_FOR_WORKERS, run: (tools, args, signal) => tools.waitForWorkers(args, { signal }) },
  { name: 'message_worker', spec: MESSAGE_WORKER, run: (tools, args) => tools.messageWorker(args) },
  { name: 'end_worker', spec: END_WORKER, run: (tools, args) => tools.endWorker(args) },
  { name: 'answer_worker', spec: ANSWER_WORKER, run: (tools, args) => tools.answerWorker(args) },
  { name: 'merge_worker', spec: MERGE_WORKER, run: (tools, args) => tools.mergeWorker(args) },
  { name: 'run_checks', spec: RUN_CHECKS, run: (tools, args) => tools.runChecks(args) },
];

function serverFor(tools, signal) {
  const server = new McpServer({ name: 'switchyard', version: VERSION });
  for (const { name, spec, run } of TOOLS) server.registerTool(name, spec, (args) => answer(() => run(tools, args, signal)));
  return server;
}

function refuse(res, status, error) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: error }, id: null }));
}

/**
 * @param {{ leadFrom: (authorization?: string) => Promise<string|null>,
 *   toolsFor: (leadId: string) => { startWorker, listWorkers, workerStatus, waitForWorkers, messageWorker, endWorker, answerWorker, mergeWorker, runChecks } }} deps
 *   `toolsFor(lead)` gives the lead's tools (see lead-tools.js), each resolving to what the lead is told.
 */
export function createMcpEndpoint({ leadFrom, toolsFor }) {
  return {
    async handle(req, res) {
      if (req.headers.origin !== undefined) return refuse(res, 403, 'Browsers may not use switchyard\'s MCP server');
      const lead = await leadFrom(req.headers.authorization);
      if (!lead) return refuse(res, 401, 'A lead token is needed');
      // Stateless, so there's no stream to open (GET) or session to end (DELETE).
      if (req.method !== 'POST') return refuse(res, 405, 'Method not allowed');
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (error) {
        return refuse(res, error instanceof ActionError ? error.status : 400, messageOf(error));
      }
      // Aborted when the client hangs up, so a wait it gave up on stops.
      const gone = new AbortController();
      const server = serverFor(toolsFor(lead), gone.signal);
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        gone.abort();
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (error) {
        if (!res.headersSent) refuse(res, 500, `switchyard's MCP server failed: ${messageOf(error)}`);
      }
      return undefined;
    },
  };
}
