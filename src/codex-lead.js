import { ActionError } from './errors.js';
import { runInLoginShell } from './login-shell.js';
import { mcpUrlFor } from './lead-access.js';
import { PROMPT_WORD, shellQuoteAlways } from './shell.js';
import { WAIT } from './worker-wait.js';

/*
 * Start ▾ › Lead with Codex: OpenAI's Codex CLI leads the task, as you have
 * it set up (its model, its sign-in, its own config.toml), in the task's
 * window like any agent. switchyard's MCP server is added for this run only,
 * with -c overrides, so nothing is written to your Codex config. The lead's
 * token stays in a file only you can read: Codex reads it with
 * http_headers_helper, so it's never on a command line, on screen, or in the
 * environment of the commands Codex runs. It has no session switchyard reads,
 * so it hears nothing from switchyard in between, and waits for its workers
 * with wait_for_workers; you talk to it in its window.
 */

// Extra time Codex gives a tool call beyond wait_for_workers' longest wait, so the wait ends first.
const WAIT_MARGIN_SECONDS = 60;
const INSTALL = 'npm install -g @openai/codex (or brew install codex), then sign in with codex login';
// How a shell, or Node when there's no shell, says there's no such command.
const NOT_FOUND = /command not found|ENOENT/;

/** A TOML string: JSON's quoting is TOML's for a basic string. */
const toml = (text) => JSON.stringify(text);
/** One -c override of switchyard's MCP server entry, quoted for the shell. */
const override = (key, value) => `-c ${shellQuoteAlways(`mcp_servers.switchyard.${key}=${value}`)}`;

/**
 * A Codex lead, shaped as much like an agent provider (see agents/providers.js) as New task needs to start it.
 * Codex is looked for as its window will run it: in your login shell (see login-shell.js), whose PATH can differ
 * from switchyard's.
 * @param {{ port: number, inLoginShell?: (command: string) => Promise<string>, version?: () => Promise<string> }} deps
 *   `port` is switchyard's, for its MCP server; `version()` runs codex --version, to see that Codex is there.
 */
export function createCodexLead({
  port,
  inLoginShell = (command) => runInLoginShell(command),
  version = () => inLoginShell('codex --version'),
}) {
  /** Refuse, saying how to get it, when Codex isn't installed (or doesn't run). */
  async function check() {
    try {
      await version();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (NOT_FOUND.test(message)) throw new ActionError(409, `Codex isn't installed, or isn't on your shell's PATH: ${INSTALL}`);
      throw new ActionError(409, `Codex doesn't run (${message})`);
    }
  }

  return {
    id: 'codex',
    label: 'Codex',
    command: 'codex',
    takesLaunchOptions: true,
    // No session switchyard can see: it has started once it keeps running (see task-starts.js).
    hasSession: false,
    check,
    /**
     * The command line: Codex with switchyard's MCP server (its address, the command that reads the lead's token,
     * its tools allowed without asking, time enough to wait for workers); the task from the window's environment.
     * @param {string} prompt
     * @param {{ mcpHeaders?: string }} [options] `mcpHeaders` is the lead's token file (see lead-access.js).
     */
    launchCommand(prompt, { mcpHeaders } = {}) {
      if (!prompt) throw new Error('A Codex lead needs its task');
      if (!mcpHeaders) throw new Error('A Codex lead needs the file with the lead\'s token');
      return [
        'codex',
        override('url', toml(mcpUrlFor(port))),
        override('http_headers_helper', toml(`cat ${shellQuoteAlways(mcpHeaders)}`)),
        override('default_tools_approval_mode', toml('approve')),
        override('tool_timeout_sec', WAIT.maxSeconds + WAIT_MARGIN_SECONDS),
        PROMPT_WORD,
      ].join(' ');
    },
  };
}
