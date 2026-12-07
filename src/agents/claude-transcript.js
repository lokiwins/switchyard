import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { currentActivity, lastReply, replyText } from './claude-activity.js';
import { contextSize } from './context-tokens.js';
import { codeOf } from '../errors.js';

const TAIL_BYTES = 256 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_PROMPT_SCAN_BYTES = 64 * 1024 * 1024;
const PROMPT_PREVIEW_CHARS = 600;
// How far into a transcript to look for its first prompt; it's normally in the first few lines.
const FIRST_PROMPT_SCAN_BYTES = 8 * 1024 * 1024;
const INTERRUPT_PREFIX = '[Request interrupted by user';
const EXIT_COMMAND = /<command-name>\/(exit|quit)<\/command-name>/;
const LOCAL_COMMAND = /^<(local-command-stdout|command-name)>/;

/**
 * How a session's last turn ended:
 * - interrupted: the process died mid-turn (unanswered prompt, tool call or tool result)
 * - stopped: you pressed Esc to interrupt the agent
 * - exited: you ran /exit or /quit
 * - finished: the agent completed its turn
 * - failed: the turn stopped on an API error Claude Code gave up on (a rate limit, an outage…)
 * - unknown: no conversation found in the transcript (as far back as it's read)
 * @typedef {'interrupted'|'stopped'|'exited'|'finished'|'failed'|'unknown'} EndState
 */

// Room for Claude Code's API error codes ("rate_limit", "server_error"…); a longer one is cut.
const MAX_ERROR_CHARS = 64;

/** Claude Code stores transcripts under projects/<cwd with non-alphanumerics replaced by "-">. */
export function transcriptDirName(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

export function promptText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((part) => part.type === 'tool_result')) return null;
  const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  return text || null;
}

export function isHumanPrompt(entry) {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) return false;
  if (entry.origin && entry.origin.kind !== 'human') return false;
  const text = promptText(entry.message?.content);
  return typeof text === 'string' && text !== '' && !text.startsWith('<') && !text.startsWith(INTERRUPT_PREFIX);
}

function isConversational(entry) {
  return (entry.type === 'user' || entry.type === 'assistant')
    && !entry.isSidechain && !entry.isMeta && !entry.isCompactSummary;
}

/** @returns {EndState} */
export function classifyEnding(entries) {
  const conversation = entries.filter(isConversational);
  const last = conversation.at(-1);
  if (!last) return 'unknown';

  const content = last.message?.content;
  const parts = Array.isArray(content) ? content : [];
  // Claude Code writes an API error it gave up on (rate limit, overloaded…) as an assistant message of its own.
  if (last.type === 'assistant' && last.isApiErrorMessage) return 'failed';
  if (last.type === 'assistant') return parts.some((p) => p.type === 'tool_use') ? 'interrupted' : 'finished';
  if (parts.some((p) => p.type === 'tool_result')) return 'interrupted';

  const text = promptText(content) ?? '';
  if (text.startsWith(INTERRUPT_PREFIX)) return 'stopped';
  if (LOCAL_COMMAND.test(text)) {
    const recent = conversation.slice(-3).map((e) => promptText(e.message?.content) ?? '');
    return recent.some((t) => EXIT_COMMAND.test(t)) ? 'exited' : 'finished';
  }
  return isHumanPrompt(last) ? 'interrupted' : 'unknown';
}

/** The API error a failed turn stopped on, as Claude Code recorded it (e.g. "rate_limit"); null when the turn didn't fail. */
function endErrorOf(entries) {
  const last = entries.findLast(isConversational);
  return last?.isApiErrorMessage && typeof last.error === 'string' ? last.error.slice(0, MAX_ERROR_CHARS) : null;
}

function truncate(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function parseLines(lines) {
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function previewPrompt(entry) {
  return entry ? truncate(promptText(entry.message.content), PROMPT_PREVIEW_CHARS) : null;
}

/** Pull prompt, reply, activity, titles, location, activity time, linked PRs and end state out of transcript lines. */
export function summarizeTranscript(lines) {
  const entries = parseLines(lines);
  const lastOf = (predicate) => entries.findLast(predicate);
  const lastStamped = lastOf((e) => e.timestamp);
  const prLinks = entries.filter((e) => e.type === 'pr-link').map((e) => ({ number: e.prNumber, url: e.prUrl }));
  return {
    lastPrompt: previewPrompt(lastOf(isHumanPrompt)),
    // What Claude last said, and the tool call a turn is still in the middle of.
    lastReply: lastReply(entries),
    activity: currentActivity(entries),
    lastActivityAt: lastStamped ? Date.parse(lastStamped.timestamp) : null,
    gitBranch: lastOf((e) => e.gitBranch)?.gitBranch ?? null,
    cwd: lastOf((e) => e.cwd)?.cwd ?? null,
    title: lastOf((e) => e.type === 'ai-title')?.aiTitle ?? null,
    agentName: lastOf((e) => e.type === 'agent-name')?.agentName ?? null,
    prLinks: [...new Map(prLinks.map((pr) => [pr.number, pr])).values()],
    endState: classifyEnding(entries),
    endError: endErrorOf(entries),
    // How full the context was on the last call, as Claude reported it (subagents' own calls left out); null before any.
    contextTokens: contextSize(lastOf((e) => e.type === 'assistant' && !e.isSidechain && e.message?.usage)?.message.usage),
  };
}

async function readRange(handle, start, end) {
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(end - start), 0, end - start, start);
  return buffer.subarray(0, bytesRead);
}

async function readTailLines(handle, size) {
  const start = Math.max(0, size - TAIL_BYTES);
  const lines = (await readRange(handle, start, size)).toString('utf8').split('\n');
  return start > 0 ? lines.slice(1) : lines;
}

/**
 * Walk the file backwards in chunks for the last `count` entries that match, oldest first; a line must hold
 * one of the markers to be read. Lines are split on raw bytes so multi-byte characters never straddle a chunk.
 */
async function findLastBackwards(handle, size, { marker, predicate, count = 1 }) {
  const markers = [marker].flat();
  let carry = Buffer.alloc(0);
  let found = [];
  const floor = Math.max(0, size - MAX_PROMPT_SCAN_BYTES);
  for (let end = size; end > floor && found.length < count; end -= SCAN_CHUNK_BYTES) {
    const start = Math.max(floor, end - SCAN_CHUNK_BYTES);
    const buffer = Buffer.concat([await readRange(handle, start, end), carry]);
    const firstNewline = start > floor ? buffer.indexOf(10) : -1;
    carry = firstNewline >= 0 ? buffer.subarray(0, firstNewline) : Buffer.alloc(0);
    const lines = buffer.subarray(firstNewline + 1).toString('utf8').split('\n').filter((line) => markers.some((m) => line.includes(m)));
    found = [...parseLines(lines).filter(predicate), ...found];
  }
  return found.slice(-count);
}

// Enough of the conversation to tell how it ended (an /exit shows up to three entries back).
const ENDING_ENTRIES = 3;

/** Summarize a transcript file, scanning further back only for fields the tail lacks. */
export async function summarizeFile(file) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const summary = summarizeTranscript(await readTailLines(handle, size));
    const before = Math.max(0, size - TAIL_BYTES);
    if (before === 0) return summary;
    const last = async (options) => (await findLastBackwards(handle, before, options)).at(-1) ?? null;
    const prompt = summary.lastPrompt ? null : await last({ marker: '"type":"user"', predicate: isHumanPrompt });
    const reply = summary.lastReply ? null
      : await last({ marker: '"type":"assistant"', predicate: (e) => lastReply([e]) !== null });
    const title = summary.title ? null : await last({ marker: '"type":"ai-title"', predicate: (e) => e.type === 'ai-title' });
    // A tail with no conversation in it (a compaction's re-attached files can fill it) says nothing of how it ended.
    const ending = summary.endState !== 'unknown' ? null
      : await findLastBackwards(handle, before, { marker: ['"type":"user"', '"type":"assistant"'], predicate: isConversational, count: ENDING_ENTRIES });
    return {
      ...summary,
      endState: ending?.length ? classifyEnding(ending) : summary.endState,
      endError: ending?.length ? endErrorOf(ending) : summary.endError,
      lastPrompt: summary.lastPrompt ?? previewPrompt(prompt),
      title: summary.title ?? title?.aiTitle ?? null,
      lastReply: summary.lastReply ?? (reply ? lastReply([reply]) : null),
    };
  } finally {
    await handle.close();
  }
}

/** The last reply in a transcript in full, Markdown and all (a review's report); null when it has none. */
export async function lastReplyText(file) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const [entry] = await findLastBackwards(handle, size, { marker: '"type":"assistant"', predicate: (e) => replyText(e) !== null });
    return entry ? replyText(entry) : null;
  } finally {
    await handle.close();
  }
}

/** The first thing you asked in a transcript, whole; null when there's none near the start or no file. */
export async function firstPrompt(file) {
  const stream = createReadStream(file, { encoding: 'utf8', end: FIRST_PROMPT_SCAN_BYTES - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const text of lines) {
      const [entry] = parseLines([text]);
      if (entry && isHumanPrompt(entry)) return promptText(entry.message.content);
    }
    return null;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}
