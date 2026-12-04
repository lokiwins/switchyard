import { chmod, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { codeOf } from './errors.js';

import { EVENT_HOOK_TIMEOUT_SECONDS, eventsUrl } from './session-events.js';
import { TEAM_EVENTS } from './team-events.js';

/*
 * The Claude Code hooks switchyard puts in Claude Code's user settings, so they apply to every session:
 * the one that sends permission prompts to switchyard, and the agent team hooks that tell it a team's
 * tasks and which teammates are working (see team-events.js). When switchyard isn't running a hook can't
 * connect, and Claude Code carries on as if it weren't there, showing its usual prompt.
 */

export const HOOK_PATH = '/hooks/permission-request';
// Claude Code shows its own prompt while the hook waits, so a long wait never blocks you;
// it only bounds how long a prompt stays answerable from the page.
// Keep in step with MAX_AGE_MS in approvals.js.
const HOOK_TIMEOUT_SECONDS = 3600;
const PERMISSION_EVENT = 'PermissionRequest';

// 127.0.0.1, not localhost: the server listens on IPv4 only, and localhost may resolve to ::1.
export const hookUrl = (port) => `http://127.0.0.1:${port}${HOOK_PATH}`;

/** Each hook switchyard installs: its event, and the one handler it adds for it. */
const userHooks = (port) => [
  { event: PERMISSION_EVENT, hook: { type: 'http', url: hookUrl(port), timeout: HOOK_TIMEOUT_SECONDS } },
  ...TEAM_EVENTS.map((event) => ({ event, hook: { type: 'http', url: eventsUrl(port), timeout: EVENT_HOOK_TIMEOUT_SECONDS } })),
];

const isOurs = ({ url }) => (hook) => hook?.type === 'http' && hook.url === url;
const has = (settings, { event, hook }) => (settings.hooks?.[event] ?? []).some((matcher) => (matcher.hooks ?? []).some(isOurs(hook)));

/** The events switchyard's hooks are installed for, in these settings. */
export function installedHooks(settings, port) {
  return userHooks(port).filter((spec) => has(settings, spec)).map(({ event }) => event);
}

/** Whether permission prompts are sent to switchyard. */
export function isHookInstalled(settings, port) {
  return installedHooks(settings, port).includes(PERMISSION_EVENT);
}

/** Settings with switchyard's hooks added: those missing only (unchanged if all are there). */
export function withHook(settings, port) {
  const missing = userHooks(port).filter((spec) => !has(settings, spec));
  if (missing.length === 0) return settings;
  const hooks = missing.reduce((all, { event, hook }) => ({ ...all, [event]: [...(all[event] ?? []), { hooks: [hook] }] }), settings.hooks ?? {});
  return { ...settings, hooks };
}

/** `hooks` with `spec`'s handler taken out, and its event's matchers left empty by that. */
function withoutOne(hooks, { event, hook }) {
  const matchers = (hooks[event] ?? [])
    .map((matcher) => ({ ...matcher, hooks: (matcher.hooks ?? []).filter((h) => !isOurs(hook)(h)) }))
    .filter((matcher) => matcher.hooks.length > 0);
  const { [event]: _removed, ...others } = hooks;
  return matchers.length > 0 ? { ...others, [event]: matchers } : others;
}

/** Settings with switchyard's hooks taken out, and any matcher left empty by that. */
export function withoutHook(settings, port) {
  const present = userHooks(port).filter((spec) => has(settings, spec));
  if (present.length === 0) return settings;
  return { ...settings, hooks: present.reduce(withoutOne, settings.hooks ?? {}) };
}

export async function readClaudeSettings(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON, so switchyard won't change it`);
  }
}

/**
 * Write via a temporary file, so Claude Code never reads a half-written
 * settings file. A symlinked settings file is written through, and the
 * file keeps its permissions.
 */
export async function writeClaudeSettings(file, settings) {
  const target = await realpath(file).catch(() => file);
  const mode = await stat(target).then((info) => info.mode & 0o777, () => 0o600);
  const temp = `${target}.switchyard-${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode });
  await chmod(temp, mode);
  await rename(temp, target);
}
