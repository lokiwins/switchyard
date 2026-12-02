import { ActionError, messageOf } from '../errors.js';
import { SSE_HEADERS, sendJson, sendActionError } from './respond.js';
import { navFor, agentsPayload } from './payloads.js';

// The server-sent event streams: Agents, a session's graph, PRs, and a live terminal.

const STREAM_HEARTBEAT_MS = 25_000;

const TERMINAL_RETRY_MS = 2_000;

/**
 * Server-sent events: the Agents page's data now, then again whenever a
 * session or a waiting prompt changes (see agent-feed.js).
 */
export async function streamAgents(req, res, services) {
  const { stateService, agentFeed } = services;
  res.writeHead(200, SSE_HEADERS);
  const send = (data) => {
    if (!res.writableEnded && !res.destroyed) res.write(`event: agents\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // Subscribe first, so a change while the first copy is built isn't missed; the page keeps the newest.
  const unsubscribe = agentFeed.subscribe(send);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), STREAM_HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
  try {
    // The cached copy shows at once; it can predate a change missed while the page was hidden, so a fresh one follows.
    send(await agentsPayload(services, await stateService.getSessions()));
    agentFeed.changed();
  } catch (error) {
    res.write(`event: failure\ndata: ${JSON.stringify({ error: messageOf(error) })}\n\n`);
  }
}

/**
 * Server-sent events for the graph page: a session's context graph now, then
 * again whenever its transcript or a subagent's grows (see session-graphs.js).
 */
export async function streamGraph(req, res, url, { sessionGraphs }) {
  let stop = () => {};
  let closed = false;
  req.on('close', () => {
    closed = true;
    stop();
  });
  try {
    const unsubscribe = await sessionGraphs.subscribe(url.searchParams.get('session'), (graph) => {
      if (!res.headersSent) res.writeHead(200, SSE_HEADERS);
      if (!res.writableEnded && !res.destroyed) res.write(`event: graph\ndata: ${JSON.stringify(graph)}\n\n`);
    });
    if (closed) return unsubscribe();
    const heartbeat = setInterval(() => res.write(': ping\n\n'), STREAM_HEARTBEAT_MS);
    stop = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
  return undefined;
}

/**
 * Server-sent events: the current PR page now, then again whenever GitHub
 * reports a change. A comment line every 25s keeps the connection open.
 */
export async function streamPrs(req, res, services) {
  const { prService, capabilities } = services;
  res.writeHead(200, SSE_HEADERS);
  // Skip a page identical to the last one sent (e.g. the initial send racing the first update).
  /** @type {string | null} */
  let lastSent = null;
  const send = async (page) => {
    const { generatedAt, ...content } = page;
    const signature = JSON.stringify(content);
    if (signature === lastSent) return;
    lastSent = signature;
    const nav = await navFor(services, { prs: page });
    res.write(`event: prs\ndata: ${JSON.stringify({ ...page, nav, capabilities })}\n\n`);
  };
  const unsubscribe = prService.subscribe(send);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), STREAM_HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
  try {
    await send(await prService.getPrs());
  } catch (error) {
    res.write(`event: failure\ndata: ${JSON.stringify({ error: messageOf(error) })}\n\n`);
  }
}

/**
 * Server-sent events for the live terminal: `ready` with its token and size,
 * `output` as base64 bytes, `resize` when the pane's size changes, `end`
 * when the pane goes. Opening one attaches a
 * tmux client, so only this page may: browsers mark requests from other sites
 * in Sec-Fetch-Site (and couldn't read the stream anyway).
 */
export async function streamTerminal(req, res, url, { liveTerminals }) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return sendJson(res, 403, { success: false, error: 'Cross-origin request refused' });
  const event = (name, data) => { if (!res.writableEnded) res.write(`event: ${name}\ndata: ${data}\n\n`); };
  /** @type {(() => void) | null} */
  let close = null;
  let closed = false;
  req.on('close', () => {
    closed = true;
    close?.();
  });
  try {
    // The size the page has room for, so the first screen comes at it (ignored unless it's a usable size).
    const size = (name) => Number(url.searchParams.get(name));
    close = await liveTerminals.start({ sessionId: url.searchParams.get('sessionId'), cols: size('cols'), rows: size('rows') }, {
      ready: (info) => {
        res.writeHead(200, SSE_HEADERS);
        // If the stream drops, the browser reconnects after this long (a new terminal, a fresh copy).
        res.write(`retry: ${TERMINAL_RETRY_MS}\n\n`);
        event('ready', JSON.stringify(info));
      },
      output: (bytes) => event('output', bytes.toString('base64')),
      resize: (size) => event('resize', JSON.stringify(size)),
      end: () => {
        event('end', '{}');
        res.end();
      },
    });
    if (closed) close?.();
  } catch (error) {
    if (error instanceof ActionError) return sendActionError(res, error);
    throw error;
  }
  return undefined;
}
