import { run } from './exec.js';

/*
 * What a new terminal tab, or a new switchyard tmux window, finds on its PATH:
 * not switchyard's own, but what your login shell builds from your profile.
 */

// The PATH a new terminal tab starts from, before your profile adds to it. switchyard's own PATH is no guide:
// a Node version manager puts its own bin folder (and any old global `claude` in it) at the front of it.
export const LOGIN_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
// A profile that hangs (waiting on a prompt, say) shouldn't hold up whatever asked.
const LOGIN_SHELL_TIMEOUT_MS = 10_000;

/**
 * Run `command` as a new switchyard window runs what's typed into it: in your shell, as a login and interactive
 * shell (so it reads the same profile and rc files), from LOGIN_PATH. Resolves with its stdout.
 * @param {string} command
 * @param {{ shell?: string, env?: NodeJS.ProcessEnv, timeout?: number, exec?: typeof run }} [options]
 */
export function runInLoginShell(command, { shell = process.env.SHELL || '/bin/sh', env = process.env, timeout = LOGIN_SHELL_TIMEOUT_MS, exec = run } = {}) {
  return exec(shell, ['-l', '-i', '-c', command], { env: { ...env, PATH: LOGIN_PATH }, timeout });
}
