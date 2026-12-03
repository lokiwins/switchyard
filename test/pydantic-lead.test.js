import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOCAL_SERVERS } from '../shared/local-models.ts';
import { PYDANTIC_LEAD_RUNNER, createPydanticLead } from '../src/pydantic-lead.js';

const RUNNER = '/opt/switchyard/lead-runner/pydantic_lead.py';
const leadFor = (leads, options = {}) => createPydanticLead({ settings: () => ({ serverUrl: null, ...leads }), runner: RUNNER, ...options });

// A stand-in local server: its /models list, or no answer at all.
function server({ models = [], down = false, status = 200 } = {}) {
  const asked = [];
  const fetch = async (url, options) => {
    asked.push({ url, timeout: Boolean(options?.signal) });
    if (down) throw new TypeError('fetch failed');
    return { ok: status === 200, status, json: async () => ({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }) };
  };
  return { fetch, asked };
}

test('the lead runs switchyard\'s script with uv, given the lead\'s MCP config, the model and its local server; the task comes from the window\'s environment', () => {
  const lead = leadFor({ pydanticAiModel: 'ollama:qwen3.5:9b' });
  assert.equal(
    lead.launchCommand('Lead it', { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json', settings: '/cfg/hooks.json' }),
    `uv run --quiet --script '${RUNNER}' --mcp-config '/cfg/leads/sy-k3x9q2.mcp.json' --model 'ollama:qwen3.5:9b' --base-url 'http://localhost:11434/v1' "$SWITCHYARD_PROMPT"`,
  );
  assert.equal(lead.command, 'uv');
  assert.equal(lead.hasSession, false);
  assert.equal(lead.takesLaunchOptions, true);
});

test('each local server is found where it usually listens, or where Settings › Leads says', () => {
  for (const { id, url } of LOCAL_SERVERS.filter((s) => s.url)) {
    assert.match(leadFor({ pydanticAiModel: `${id}:some-model` }).launchCommand('Lead it', { mcpConfig: '/m.json' }), new RegExp(`--base-url '${url}'`), id);
  }
  const elsewhere = leadFor({ pydanticAiModel: 'lmstudio:qwen3.5-9b', serverUrl: 'http://192.168.1.20:1234/v1' });
  assert.match(elsewhere.launchCommand('Lead it', { mcpConfig: '/m.json' }), /--base-url 'http:\/\/192\.168\.1\.20:1234\/v1'/);
  const other = leadFor({ pydanticAiModel: 'openai-compatible:qwen3', serverUrl: 'http://localhost:1337/v1' });
  assert.match(other.launchCommand('Lead it', { mcpConfig: '/m.json' }), /--model 'openai-compatible:qwen3' --base-url 'http:\/\/localhost:1337\/v1'/);
});

test('a hosted model is left to Pydantic AI: no server address', () => {
  const command = leadFor({ pydanticAiModel: 'anthropic:claude-sonnet-5-5' }).launchCommand('Lead it', { mcpConfig: '/m.json' });
  assert.match(command, /--model 'anthropic:claude-sonnet-5-5' "\$SWITCHYARD_PROMPT"$/);
});

test('the model is read as each lead starts, so a saved change applies to the next one', () => {
  let model = 'ollama:qwen3.5:9b';
  const lead = createPydanticLead({ settings: () => ({ pydanticAiModel: model, serverUrl: null }), runner: '/r.py' });
  model = 'vllm:Qwen/Qwen3-8B';
  assert.match(lead.launchCommand('Lead it', { mcpConfig: '/m.json' }), /--model 'vllm:Qwen\/Qwen3-8B' --base-url 'http:\/\/localhost:8000\/v1'/);
});

test('it needs the lead\'s MCP config and a task', () => {
  const lead = leadFor({ pydanticAiModel: 'ollama:qwen3.5:9b' });
  assert.throws(() => lead.launchCommand('Lead it', {}), /MCP config/);
  assert.throws(() => lead.launchCommand('', { mcpConfig: '/m.json' }), /task/);
});

test('before a lead starts, its local server must answer; else it is refused, saying which program and where', async () => {
  const { fetch, asked } = server({ down: true });
  await assert.rejects(leadFor({ pydanticAiModel: 'lmstudio:qwen3.5-9b' }, { fetch }).check(), (error) => error.status === 409
    && /LM Studio/.test(error.message) && /http:\/\/localhost:1234\/v1/.test(error.message));
  assert.deepEqual(asked, [{ url: 'http://localhost:1234/v1/models', timeout: true }]);
  const failing = server({ status: 500 });
  await assert.rejects(leadFor({ pydanticAiModel: 'llamacpp:any' }, { fetch: failing.fetch }).check(), (error) => error.status === 409);
  const up = server({ models: ['qwen3.5-9b'] });
  await leadFor({ pydanticAiModel: 'lmstudio:qwen3.5-9b' }, { fetch: up.fetch }).check();
});

test('Ollama must have the model pulled, as it names its models exactly', async () => {
  const { fetch } = server({ models: ['llama3.2:latest'] });
  await assert.rejects(leadFor({ pydanticAiModel: 'ollama:qwen3.5:9b' }, { fetch }).check(), (error) => error.status === 409 && /ollama pull qwen3\.5:9b/.test(error.message));
  await leadFor({ pydanticAiModel: 'ollama:qwen3.5:9b' }, { fetch: server({ models: ['qwen3.5:9b'] }).fetch }).check();
  // "llama3.2" is what Ollama lists as llama3.2:latest.
  await leadFor({ pydanticAiModel: 'ollama:llama3.2' }, { fetch }).check();
});

test('a hosted model is not checked: there is no server of yours to ask', async () => {
  const { fetch, asked } = server({ down: true });
  await leadFor({ pydanticAiModel: 'openai:gpt-5.2-mini' }, { fetch }).check();
  assert.deepEqual(asked, []);
});

test('the script ships with switchyard, pinned to its Pydantic AI version, and reads the arguments the command gives it', () => {
  assert.ok(existsSync(PYDANTIC_LEAD_RUNNER));
  const script = readFileSync(PYDANTIC_LEAD_RUNNER, 'utf8');
  assert.match(script, /^# \/\/\/ script$/m);
  assert.match(script, /"pydantic-ai-slim\[[a-z,]*mcp[a-z,]*\]==\d+\.\d+\.\d+"/);
  for (const option of ['--mcp-config', '--model', '--base-url']) assert.match(script, new RegExp(option));
});
