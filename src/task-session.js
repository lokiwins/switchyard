import { basename } from 'node:path';
import { MAX_PROMPT_BYTES, fitsPrompt } from '../shared/task-limits.ts';
import { PROMPT_VAR } from './shell.js';
import { TmuxError, windowNameFor } from './tmux.js';

/*
 * The one tmux session switchyard runs Claude in: each new task or resumed
 * session is a window (tab) in it, so Jump, Reply, Stop and the live terminal
 * all reach it through tmux.
 */

export const TASK_SESSION = 'switchyard';
// A window named after its folder gets -2, -3… when taken, up to this.
const MAX_NAME_TRIES = 50;
// A new shell's terminal keeps at most 1024 bytes of a line typed before the shell is ready (macOS's MAX_CANON);
// the rest is dropped, leaving an unclosed quote the shell waits on. So the task itself goes in the environment.
export const MAX_TYPED_BYTES = 1000;

/** A free window name for `folder`: its name, then -2, -3… */
export async function freeWindowName(tmux, folder) {
  const base = windowNameFor(basename(folder));
  for (let n = 1; n <= MAX_NAME_TRIES; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!(await tmux.hasWindow(TASK_SESSION, name))) return name;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Open a background window named `name` in `cwd`, with `prompt` (the task,
 * when there is one) in its environment for `command` to read (see
 * PROMPT_WORD in shell.js), and type `command` into its shell. If typing
 * fails, the window is closed again. `tags` are user options set on the
 * window first (see lead-windows.js), so what runs in it can be found again.
 * Resolves to the window as "switchyard:<name>", with its ids.
 * @param {{ newWindow: Function, sendLine: Function, killWindow: Function, setWindowOption: Function }} tmux
 * @param {{ name: string, cwd: string, command: string, prompt?: string, tags?: Record<string, string> }} options
 */
export async function runInWindow(tmux, { name, cwd, command, prompt, tags = {} }) {
  const bytes = Buffer.byteLength(command);
  if (bytes > MAX_TYPED_BYTES) {
    throw new TmuxError(400, `The command to start it is too long to type (${bytes} bytes; at most ${MAX_TYPED_BYTES})`);
  }
  if (prompt && !fitsPrompt(prompt)) throw new TmuxError(400, `The task is too long to start it with (at most ${MAX_PROMPT_BYTES} bytes)`);
  const env = prompt ? { env: { [PROMPT_VAR]: prompt } } : {};
  const opened = await tmux.newWindow({ session: TASK_SESSION, name, cwd, ...env });
  try {
    for (const [tag, value] of Object.entries(tags)) await tmux.setWindowOption(opened.window, tag, value);
    await tmux.sendLine(opened.pane, command);
  } catch (error) {
    await tmux.killWindow(opened.window).catch(() => {});
    throw error;
  }
  return { place: `${TASK_SESSION}:${name}`, window: opened.window, pane: opened.pane };
}
