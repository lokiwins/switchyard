import * as z from 'zod';
import { LEAD_HARNESS_IDS } from './lead-harnesses.ts';

/*
 * Every action the pages POST, and the shape of its JSON body: the one place
 * that shape is written. The server checks each body against it before the
 * action's service runs (see src/http/post-routes.js); the pages take their
 * types from it (see web/src/lib/api.ts, which imports types only, so zod
 * isn't in the pages' bundle), so a page sending the wrong shape fails the
 * type check.
 *
 * Only the shape lives here: an object with exactly these fields, each of
 * this type. The services keep their own rules (lengths, formats, which values
 * are allowed, whether a path is one of your worktrees) and the words they
 * answer with.
 */

const text = z.string();
const optionalText = z.string().optional();
const nullableText = z.string().nullable().optional();
const count = z.number();
const flag = z.boolean();

const session = z.strictObject({ sessionId: text });
const sessions = z.strictObject({ sessionIds: z.array(text) });
const prRef = z.strictObject({ repo: text, number: count });
const taskId = z.strictObject({ id: text });
// A live terminal's token is null until the page has one; the service answers that it's no longer open.
const terminalToken = z.string().nullable();
// A task's own fields, as the task pane edits them.
const taskFields = { notes: optionalText, dueOn: nullableText, links: z.array(text).optional() };

export const ACTION_BODIES = {
  '/api/prs/copilot-review': prRef,
  '/api/prs/review': prRef,
  '/api/prs/review/discard': prRef,
  '/api/approvals/decide': z.strictObject({ id: text, behavior: z.enum(['allow', 'deny']), message: optionalText }),
  '/api/terminal/focus': session,
  // Section by section, as the form has them; a number it can't read is sent as typed, so Settings can say what's
  // wrong. Every value is checked there (see settings-file.js and settings.js).
  '/api/settings/save': z.record(z.string(), z.unknown()),
  '/api/terminal/show-sessions': z.strictObject({}),
  '/api/terminal/reply': z.strictObject({ sessionId: text, text }),
  '/api/terminal/interrupt': session,
  '/api/terminal/end': session,
  '/api/agents/hide': sessions,
  '/api/agents/unhide': sessions,
  '/api/agents/trash': session,
  '/api/agents/restore': session,
  // An option by its number and label (with text to add, or to amend it), or `next` to move to the next tab; with
  // the question the page saw, so an answer meant for one that's gone isn't typed into another.
  '/api/terminal/answer': z.strictObject({
    sessionId: text,
    question: nullableText,
    next: flag.optional(),
    number: count.optional(),
    label: optionalText,
    text: optionalText,
    amend: flag.optional(),
  }),
  '/api/terminal/input': z.strictObject({ token: terminalToken, data: text }),
  '/api/terminal/resize': z.strictObject({ token: terminalToken, cols: count, rows: count }),
  '/api/terminal/ack': z.strictObject({ token: terminalToken, bytes: count }),
  '/api/tasks/new': z.strictObject({ repo: text, prompt: text, branch: optionalText, provider: nullableText, base: nullableText }),
  '/api/tasks/trust': z.strictObject({ path: text, trust: flag }),
  '/api/worktrees/cleanup': z.strictObject({ path: text }),
  '/api/worktrees/leftovers/trash': z.strictObject({ path: text }),
  '/api/terminal/resume': session,
  // Open a shell or an agent in the worktree, or resume one of its sessions.
  '/api/terminal/open': z.strictObject({ path: text, sessionId: optionalText, launch: optionalText }),
  '/api/hub/tasks/create': z.strictObject({
    title: text,
    ...taskFields,
    parentId: nullableText,
    // Made from a session or a worktree, it's listed under that work.
    from: z.union([z.strictObject({ sessionId: text }), z.strictObject({ worktree: text })]).nullable().optional(),
  }),
  '/api/hub/tasks/update': z.strictObject({ id: text, title: optionalText, ...taskFields }),
  '/api/hub/tasks/close': z.strictObject({ id: text, as: z.enum(['done', 'dropped']) }),
  '/api/hub/tasks/reopen': taskId,
  '/api/hub/tasks/delete': taskId,
  '/api/hub/tasks/worktree-choice': z.strictObject({ path: text, keep: flag }),
  // lead: 'pydantic-ai' or 'codex' starts a lead switchyard runs itself (see lead-harnesses.ts); 'outside' makes the
  // worktree and lead config file for a lead you run yourself (see hub-start.js).
  '/api/hub/tasks/start': z.strictObject({ id: text, repo: text, lead: z.union([flag, z.enum(LEAD_HARNESS_IDS), z.literal('outside')]).optional(), provider: nullableText }),
  '/api/hub/tasks/review': z.strictObject({ id: text, path: text }),
  '/api/worktrees/review': z.strictObject({ path: text }),
  '/api/checks/run': z.strictObject({ path: text, name: optionalText }),
  '/api/hub/ticket/status': z.strictObject({ url: text, status: text }),
  '/api/task-tools/connect': z.strictObject({ tool: text, token: text }),
  '/api/task-tools/disconnect': z.strictObject({ tool: text }),
  '/api/task-tools/workspace': z.strictObject({ tool: text, workspaceId: text }),
};

export type ActionPath = keyof typeof ACTION_BODIES;
/** What the page sends to an action. */
export type ActionBody<P extends ActionPath> = z.input<(typeof ACTION_BODIES)[P]>;

// Claude Code's hooks: an object. The approvals broker and session events check the fields they use and leave
// the rest, so a newer Claude Code that sends more still works.
export const HOOK_BODY = z.record(z.string(), z.unknown());

const KINDS: Record<string, string> = { string: 'text', number: 'a number', boolean: 'true or false', array: 'a list', object: 'an object' };

/** What's wrong with a body, in words for the page: the first field that isn't what the action takes. */
function describe(issue: z.core.$ZodIssue): string {
  const where = issue.path.join('.');
  if (issue.code === 'unrecognized_keys') {
    return `Unexpected ${issue.keys.length > 1 ? 'fields' : 'field'} ${issue.keys.map((key) => (where ? `${where}.${key}` : key)).join(', ')}`;
  }
  if (where === '') return 'Expected a JSON object';
  if (issue.code === 'invalid_type') return `Expected ${where} to be ${KINDS[issue.expected] ?? issue.expected}`;
  if (issue.code === 'invalid_value') return `Expected ${where} to be one of: ${issue.values.join(', ')}`;
  return `${where}: ${issue.message}`;
}

/** Why a body doesn't fit its schema, or null when it does; the body as read when it does. */
export function checkBody<S extends z.ZodType>(schema: S, value: unknown): { data: z.output<S>; problem: null } | { data: null; problem: string } {
  const result = schema.safeParse(value);
  if (result.success) return { data: result.data, problem: null };
  return { data: null, problem: describe(result.error.issues[0]!) };
}
