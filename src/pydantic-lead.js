import { fileURLToPath } from 'node:url';
import { localServerOf } from '../shared/local-models.ts';
import { ActionError } from './errors.js';
import { PROMPT_WORD, shellQuoteAlways } from './shell.js';

/*
 * Start ▾ › Lead with Pydantic AI: a lead that isn't Claude Code but a model
 * Pydantic AI runs, local (Ollama, LM Studio, llama.cpp, vLLM, or another
 * server with the OpenAI API) or hosted, as Settings › Leads names it. It runs
 * switchyard's script (lead-runner/pydantic_lead.py) with uv, in the task's
 * window like any agent, with the lead's MCP config, so it gets the same tools
 * a Claude lead does. It has no session switchyard can read, so it hears
 * nothing from switchyard in between, and waits for its workers with
 * wait_for_workers; you talk to it in its window.
 */

export const PYDANTIC_LEAD_RUNNER = fileURLToPath(new URL('../lead-runner/pydantic_lead.py', import.meta.url));

// How long a local model server gets to answer before a lead on it is refused.
const SERVER_CHECK_MS = 3000;
// Ollama lists a model pulled without a tag under this one.
const OLLAMA_DEFAULT_TAG = ':latest';

/** The local server a model runs on, and its address now (Settings' address, else its usual one); null for a hosted model. */
function serverFor({ pydanticAiModel: model, serverUrl }) {
  const local = localServerOf(model);
  return local ? { ...local, url: serverUrl ?? local.url } : null;
}

const modelName = (model) => model.slice(model.indexOf(':') + 1);

/**
 * A Pydantic AI lead, shaped as much like an agent provider (see agents/providers.js) as New task needs to start it.
 * @param {{ settings: () => { pydanticAiModel: string, serverUrl: string | null }, runner?: string, fetch?: typeof globalThis.fetch }} deps
 *   `settings()` is Settings › Leads, read as each lead starts.
 */
export function createPydanticLead({ settings, runner = PYDANTIC_LEAD_RUNNER, fetch = globalThis.fetch }) {
  /** Refuse, with what to do, when the model's local server isn't answering, or (Ollama) hasn't the model. */
  async function check() {
    const leads = settings();
    const server = serverFor(leads);
    if (!server) return;
    const notAnswering = (why) => new ActionError(409, `${server.label} isn't answering at ${server.url} (${why}): start it, or set where it listens in Settings › Leads`);
    let response;
    try {
      response = await fetch(`${server.url}/models`, { signal: AbortSignal.timeout(SERVER_CHECK_MS) });
    } catch (error) {
      throw notAnswering(error instanceof Error && error.name === 'TimeoutError' ? 'no answer' : 'nothing there');
    }
    if (!response.ok) throw notAnswering(`HTTP ${response.status}`);
    if (server.id !== 'ollama') return;
    const listed = await response.json().then((body) => body?.data?.map((m) => m.id) ?? [], () => []);
    const name = modelName(leads.pydanticAiModel);
    if (!listed.includes(name) && !listed.includes(`${name}${OLLAMA_DEFAULT_TAG}`)) {
      throw new ActionError(409, `Ollama doesn't have ${name}: run ollama pull ${name}, or choose another model in Settings › Leads`);
    }
  }

  return {
    id: 'pydantic-ai',
    label: 'Pydantic AI',
    command: 'uv',
    takesLaunchOptions: true,
    // No session switchyard can see: it has started once it keeps running (see task-starts.js).
    hasSession: false,
    check,
    /**
     * The command line: the script, the lead's MCP config, the model and its server; the task from the window's environment.
     * @param {string} prompt
     * @param {{ mcpConfig?: string }} [options]
     */
    launchCommand(prompt, { mcpConfig } = {}) {
      if (!prompt) throw new Error('A Pydantic AI lead needs its task');
      if (!mcpConfig) throw new Error('A Pydantic AI lead needs the lead\'s MCP config');
      const leads = settings();
      const server = serverFor(leads);
      return [
        'uv run --quiet --script', shellQuoteAlways(runner),
        '--mcp-config', shellQuoteAlways(mcpConfig),
        '--model', shellQuoteAlways(leads.pydanticAiModel),
        server && `--base-url ${shellQuoteAlways(server.url)}`,
        PROMPT_WORD,
      ].filter(Boolean).join(' ');
    },
  };
}
