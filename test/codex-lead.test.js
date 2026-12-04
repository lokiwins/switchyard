import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexLead } from '../src/codex-lead.js';
import { WAIT } from '../src/worker-wait.js';

const HEADERS = '/cfg/leads/sy-k3x9q2.headers.json';

test('the lead is Codex in its window, given switchyard\'s MCP server for this run only; the task comes from the window\'s environment', () => {
  const lead = createCodexLead({ port: 4499, version: async () => 'codex-cli 0.173.0' });
  const line = lead.launchCommand('Lead it', { mcpConfig: '/cfg/leads/sy-k3x9q2.mcp.json', mcpHeaders: HEADERS });
  assert.equal(line, [
    'codex',
    `-c 'mcp_servers.switchyard.url="http://127.0.0.1:4499/mcp"'`,
    // The token stays in its file: Codex reads it with this command, so it's never on a command line or in the environment.
    `-c 'mcp_servers.switchyard.http_headers_helper="cat '\\''${HEADERS}'\\''"'`,
    // switchyard's tools without asking, as a Claude lead has them.
    `-c 'mcp_servers.switchyard.default_tools_approval_mode="approve"'`,
    // wait_for_workers may take its longest wait without Codex giving up on it.
    `-c 'mcp_servers.switchyard.tool_timeout_sec=${WAIT.maxSeconds + 60}'`,
    '"$SWITCHYARD_PROMPT"',
  ].join(' '));
  assert.doesNotMatch(line, /Bearer/);
  assert.equal(lead.id, 'codex');
  assert.equal(lead.label, 'Codex');
  assert.equal(lead.command, 'codex');
  assert.equal(lead.hasSession, false);
  assert.equal(lead.takesLaunchOptions, true);
});

test('a lead needs its task and the file with its token', () => {
  const lead = createCodexLead({ port: 4499, version: async () => '' });
  assert.throws(() => lead.launchCommand('', { mcpHeaders: HEADERS }), /task/);
  assert.throws(() => lead.launchCommand('Lead it', {}), /token/);
});

test('a lead is refused, saying how to get Codex, when it isn\'t installed', async () => {
  const missing = createCodexLead({ port: 4499, version: async () => { throw new Error('codex --version failed: spawn codex ENOENT'); } });
  await assert.rejects(missing.check(), (error) => error.status === 409 && /Codex isn't installed/.test(error.message) && /npm install -g @openai\/codex/.test(error.message));
  await createCodexLead({ port: 4499, version: async () => 'codex-cli 0.173.0' }).check();
});

test('Codex not found by your shell counts as not installed, in zsh\'s words or bash\'s', async () => {
  for (const said of ['zsh:1: command not found: codex', 'bash: line 1: codex: command not found']) {
    const missing = createCodexLead({ port: 4499, version: async () => { throw new Error(`/bin/zsh -l -i -c codex --version failed: ${said}`); } });
    await assert.rejects(missing.check(), (error) => error.status === 409 && /Codex isn't installed/.test(error.message) && /your shell/.test(error.message));
  }
});

test('Codex is looked for as its window will run it: codex --version in your login shell', async () => {
  const ran = [];
  const lead = createCodexLead({ port: 4499, inLoginShell: async (command) => { ran.push(command); return 'codex-cli 0.173.0'; } });
  await lead.check();
  assert.deepEqual(ran, ['codex --version']);
});
