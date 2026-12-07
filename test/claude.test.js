import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClaudeProvider, readPlan, readScreenPrompt, readStatus, resumeCommand, summarizeTranscript, transcriptDirName } from '../src/agents/claude.js';
import { classifyEnding, lastReplyText, summarizeFile } from '../src/agents/claude-transcript.js';

const line = (entry) => JSON.stringify(entry);

test('transcriptDirName replaces every non-alphanumeric character', () => {
  assert.equal(transcriptDirName('/Users/jane.doe/code/repo_x'), '-Users-jane-doe-code-repo-x');
});

test('summarizeTranscript finds the last human prompt and skips tool results, meta and compactions', () => {
  const lines = [
    line({ type: 'user', origin: { kind: 'human' }, message: { content: 'first ask' }, timestamp: '2026-01-01T00:00:00Z', gitBranch: 'feat' }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] }, timestamp: '2026-01-01T00:01:00Z' }),
    line({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>x' } }),
    line({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } }),
    line({ type: 'pr-link', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12' }),
    line({ type: 'pr-link', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12' }),
    '{"truncated',
  ];

  const summary = summarizeTranscript(lines);

  assert.equal(summary.lastPrompt, 'first ask');
  assert.equal(summary.gitBranch, 'feat');
  assert.equal(summary.lastActivityAt, Date.parse('2026-01-01T00:01:00Z'));
  assert.deepEqual(summary.prLinks, [{ number: 12, url: 'https://github.com/o/r/pull/12' }]);
});

test('summarizeTranscript reads text parts of array content and truncates long prompts', () => {
  const long = 'word '.repeat(200);
  const summary = summarizeTranscript([
    line({ type: 'user', message: { content: [{ type: 'text', text: long }] } }),
  ]);
  assert.ok(summary.lastPrompt.endsWith('…'));
  assert.ok(summary.lastPrompt.length <= 600);
});

test('readStatus folds Claude Code statuses into working or waiting, keeping why', () => {
  assert.deepEqual(readStatus('busy'), { status: 'busy', needsYou: false, inBackground: false });
  assert.deepEqual(readStatus('idle'), { status: 'idle', needsYou: false, inBackground: false });
  // An open question or permission prompt: waiting on you, and more urgently than an idle session.
  assert.deepEqual(readStatus('waiting'), { status: 'idle', needsYou: true, inBackground: false });
  // A background command is running; Claude resumes by itself when it finishes.
  assert.deepEqual(readStatus('shell'), { status: 'busy', needsYou: false, inBackground: true });
  assert.deepEqual(readStatus(undefined), { status: 'unknown', needsYou: false, inBackground: false });
});

async function makeClaudeDir() {
  const dir = await mkdtemp(join(tmpdir(), 'gwm-claude-'));
  await mkdir(join(dir, 'sessions'));
  await mkdir(join(dir, 'projects'));
  return dir;
}

test('liveSessions keeps only running processes and finds prompts beyond the tail window', async () => {
  const claudeDir = await makeClaudeDir();
  const cwd = '/tmp/some.repo';
  const sessionId = 'abc-123';
  await writeFile(join(claudeDir, 'sessions', `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId, cwd, name: 'live-one', nameSource: 'user', status: 'waiting', statusUpdatedAt: 5,
  }));
  await writeFile(join(claudeDir, 'sessions', '999999999.json'), JSON.stringify({
    pid: 999_999_999, sessionId: 'dead', cwd, status: 'busy',
  }));
  const projectDir = join(claudeDir, 'projects', transcriptDirName(cwd));
  await mkdir(projectDir);
  // Push the prompt well past the 256KB tail with tool-result noise.
  const noise = line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(1000) }] } });
  const transcript = [
    line({ type: 'user', origin: { kind: 'human' }, message: { content: 'héllo — find me' } }),
    ...Array.from({ length: 2000 }, () => noise),
  ].join('\n');
  await writeFile(join(projectDir, `${sessionId}.jsonl`), transcript);

  const sessions = await createClaudeProvider({ claudeDir }).liveSessions();

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].name, 'live-one');
  assert.equal(sessions[0].nameIsCustom, true);
  assert.equal(sessions[0].status, 'idle');
  assert.equal(sessions[0].needsYou, true);
  assert.equal(sessions[0].resumeCommand, 'cd /tmp/some.repo && claude --resume abc-123');
  assert.equal(sessions[0].transcript.lastPrompt, 'héllo — find me');
});

test('liveSessions gives a team\'s lead its team, read from Claude Code\'s teams folder; others have none', async () => {
  const claudeDir = await makeClaudeDir();
  const cwd = '/tmp/team.repo';
  await writeFile(join(claudeDir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'lead-1', cwd, status: 'busy' }));
  await mkdir(join(claudeDir, 'teams', 'session-lead-1'), { recursive: true });
  await writeFile(join(claudeDir, 'teams', 'session-lead-1', 'config.json'), JSON.stringify({
    name: 'session-lead-1', leadSessionId: 'lead-1', leadAgentId: 'team-lead@session-lead-1',
    members: [
      { agentId: 'team-lead@session-lead-1', name: 'team-lead', agentType: 'team-lead', backendType: 'in-process' },
      { agentId: 'writer@session-lead-1', name: 'writer', agentType: 'general-purpose', backendType: 'in-process' },
    ],
  }));
  const [lead] = await createClaudeProvider({ claudeDir }).liveSessions();
  assert.deepEqual(lead.team, { name: 'session-lead-1', members: [{ name: 'writer', agentType: 'general-purpose', backend: 'in-process' }] });

  const plain = await makeClaudeDir();
  await writeFile(join(plain, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'solo', cwd, status: 'busy' }));
  assert.equal((await createClaudeProvider({ claudeDir: plain }).liveSessions())[0].team, null);
});

test('latestSession returns the newest transcript for a directory, or null', async () => {
  const claudeDir = await makeClaudeDir();
  const cwd = '/tmp/repo';
  const projectDir = join(claudeDir, 'projects', transcriptDirName(cwd));
  await mkdir(projectDir);
  await writeFile(join(projectDir, 'old.jsonl'), line({ type: 'user', message: { content: 'old' } }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(join(projectDir, 'new.jsonl'), line({ type: 'user', message: { content: 'new' } }));

  const provider = createClaudeProvider({ claudeDir });
  const latest = await provider.latestSession(cwd);

  assert.equal(latest.sessionId, 'new');
  assert.equal(latest.transcript.lastPrompt, 'new');
  assert.equal(await provider.latestSession('/tmp/nothing-here'), null);
});

test('recentSessions lists a folder\'s sessions newest first, skipping excluded and promptless ones', async () => {
  const claudeDir = await makeClaudeDir();
  const cwd = '/tmp/recent-repo';
  const projectDir = join(claudeDir, 'projects', transcriptDirName(cwd));
  await mkdir(projectDir);
  const write = async (id, entries) => {
    await writeFile(join(projectDir, `${id}.jsonl`), entries.map(line).join('\n'));
    await new Promise((resolve) => setTimeout(resolve, 15));
  };
  await write('first', [{ type: 'user', message: { content: 'oldest ask' } }]);
  await write('second', [{ type: 'user', message: { content: 'middle ask' } }]);
  await write('empty', [{ type: 'summary' }]);
  await write('running', [{ type: 'user', message: { content: 'live one' } }]);

  const provider = createClaudeProvider({ claudeDir });
  const recent = await provider.recentSessions(cwd, { limit: 5, exclude: new Set(['running']) });

  assert.deepEqual(recent.map((s) => s.sessionId), ['second', 'first']);
  assert.equal(recent[0].resumeCommand, 'cd /tmp/recent-repo && claude --resume second');
  assert.equal(recent[0].transcript.lastPrompt, 'middle ask');
  assert.equal((await provider.recentSessions(cwd, { limit: 1 })).length, 1);
  assert.deepEqual(await provider.recentSessions('/tmp/nothing-here'), []);
});

const user = (content, extra = {}) => ({ type: 'user', message: { content }, ...extra });
const assistant = (content) => ({ type: 'assistant', message: { content } });

test('classifyEnding detects sessions that died mid-turn', () => {
  assert.equal(classifyEnding([user('fix the bug', { origin: { kind: 'human' } })]), 'interrupted');
  assert.equal(classifyEnding([user('go'), assistant([{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Bash' }])]), 'interrupted');
  assert.equal(classifyEnding([user('go'), assistant([{ type: 'tool_use' }]), user([{ type: 'tool_result', content: 'x' }])]), 'interrupted');
});

test('classifyEnding recognises finished turns, Esc and /exit', () => {
  assert.equal(classifyEnding([user('go'), assistant([{ type: 'text', text: 'done' }])]), 'finished');
  assert.equal(classifyEnding([user('go'), user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]), 'stopped');
  assert.equal(classifyEnding([
    user('<local-command-caveat>x', { isMeta: true }),
    user('<command-name>/exit</command-name>\n<command-message>exit</command-message>'),
    user('<local-command-stdout>Goodbye!</local-command-stdout>'),
  ]), 'exited');
  assert.equal(classifyEnding([user('<command-name>/mcp</command-name>'), user('<local-command-stdout>ok</local-command-stdout>')]), 'finished');
});

test('classifyEnding skips compaction summaries and sidechains, and reports unknown without conversation', () => {
  assert.equal(classifyEnding([
    assistant([{ type: 'text', text: 'done' }]),
    user('This session is being continued…', { isCompactSummary: true }),
    user('sub-agent prompt', { isSidechain: true }),
  ]), 'finished');
  assert.equal(classifyEnding([{ type: 'mode' }, { type: 'ai-title', aiTitle: 't' }]), 'unknown');
});

test('summarizeTranscript reads the AI title, agent name and working directory', () => {
  const summary = summarizeTranscript([
    line({ type: 'user', origin: { kind: 'human' }, message: { content: 'hi' }, cwd: '/w/repo' }),
    line({ type: 'ai-title', aiTitle: 'Fix login bug' }),
    line({ type: 'agent-name', agentName: 'login-fixer' }),
  ]);
  assert.equal(summary.title, 'Fix login bug');
  assert.equal(summary.agentName, 'login-fixer');
  assert.equal(summary.cwd, '/w/repo');
  assert.equal(summary.endState, 'interrupted');
});

test('resumeCommand changes into the session directory, quoting when needed', () => {
  assert.equal(resumeCommand('/w/repo', 'id1'), 'cd /w/repo && claude --resume id1');
  assert.equal(resumeCommand("/w/it's here", 'id2'), "cd '/w/it'\\''s here' && claude --resume id2");
});

test('endedSessions lists recent, non-live transcripts with where and how they ended', async () => {
  const claudeDir = await makeClaudeDir();
  const projectDir = join(claudeDir, 'projects', transcriptDirName('/w/repo'));
  await mkdir(projectDir);
  const write = (id, entries) => writeFile(join(projectDir, `${id}.jsonl`), entries.map(line).join('\n'));
  await write('died', [{ type: 'user', origin: { kind: 'human' }, cwd: '/w/repo', timestamp: '2026-01-01T00:00:00Z', message: { content: 'refactor' } }]);
  await write('live', [{ type: 'user', cwd: '/w/repo', message: { content: 'x' } }]);
  await write('no-cwd', [{ type: 'mode' }]);
  await write('empty-exit', [
    { type: 'user', cwd: '/w/repo', message: { content: '<command-name>/exit</command-name>' } },
    { type: 'user', cwd: '/w/repo', message: { content: '<local-command-stdout>Bye!</local-command-stdout>' } },
  ]);

  const sessions = await createClaudeProvider({ claudeDir }).endedSessions({ since: 0, liveSessionIds: new Set(['live']) });

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, 'died');
  assert.equal(sessions[0].endState, 'interrupted');
  assert.equal(sessions[0].endedAt, Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(sessions[0].resumeCommand, 'cd /w/repo && claude --resume died');
});

const DIALOG = ['─'.repeat(80), ' Which color do you prefer?', ' ❯ 1. Red', '   2. Blue', ' Esc to cancel'].join('\n');
const waitingInTmux = { needsYou: true, statusUpdatedAt: 10_000, host: { kind: 'tmux', pane: '%3' } };

test('a session waiting on you shows what its screen asks, read from its host', async () => {
  const hosts = [];
  const prompt = await readScreenPrompt(waitingInTmux, async (host) => { hosts.push(host); return DIALOG; }, { now: 60_000 });
  assert.equal(prompt.question, 'Which color do you prefer?');
  assert.deepEqual(hosts, [waitingInTmux.host]);
});

test('only sessions waiting on you, in a host whose screen can be read, have a screen prompt', async () => {
  const readScreen = async () => { throw new Error('should not be read'); };
  assert.equal(await readScreenPrompt({ ...waitingInTmux, needsYou: false }, readScreen), null);
  assert.equal(await readScreenPrompt({ ...waitingInTmux, host: null }, readScreen), null);
  assert.equal(await readScreenPrompt(waitingInTmux, null), null);
  // A host it can't read (Terminal, an editor) gives no screen.
  assert.equal(await readScreenPrompt({ ...waitingInTmux, host: { kind: 'editor' } }, async () => null, { now: 60_000 }), null);
});

test('a screen read too early is read once more, but only just after the session started waiting', async () => {
  let reads = 0;
  const drawnLate = async () => (++reads === 1 ? '❯ ' : DIALOG);
  assert.equal((await readScreenPrompt(waitingInTmux, drawnLate, { retryMs: 1, now: 10_500 })).options.length, 2);
  assert.equal(reads, 2);
  reads = 0;
  assert.equal(await readScreenPrompt(waitingInTmux, async () => { reads += 1; return '❯ '; }, { retryMs: 1, now: 60_000 }), null);
  assert.equal(reads, 1, 'a long-waiting session with no dialog on screen costs one read');
});

test('a pane that cannot be read gives no prompt', async () => {
  assert.equal(await readScreenPrompt(waitingInTmux, async () => { throw new Error("can't find pane: %3"); }), null);
});

test("a plan approval's plan is read from the file it names in the plans folder", async () => {
  const plansDir = join(await mkdtemp(join(tmpdir(), 'gwm-plans-')), 'plans');
  await mkdir(plansDir);
  await writeFile(join(plansDir, 'plan-a-line.md'), '# Plan\n\n1. Add a line\n');
  assert.equal(await readPlan(plansDir, 'plan-a-line.md'), '# Plan\n\n1. Add a line\n');
  assert.equal(await readPlan(plansDir, 'gone.md'), null);
  assert.equal(await readPlan(plansDir, null), null);
  await writeFile(join(plansDir, 'huge.md'), 'x'.repeat(300 * 1024));
  assert.equal(await readPlan(plansDir, 'huge.md'), null, 'too big to send to the page');
});

test('summarizeTranscript says how full the context was on the last call, leaving out subagents\' own calls', () => {
  const usage = (input, read, written) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: written, output_tokens: 9 });
  const summary = summarizeTranscript([
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }], usage: usage(100, 20000, 300) } }),
    line({ type: 'assistant', isSidechain: true, message: { content: [], usage: usage(5, 999999, 0) } }),
  ]);
  assert.equal(summary.contextTokens, 20400);
  assert.equal(summarizeTranscript([line({ type: 'user', message: { content: 'ask' } })]).contextTokens, null);
});

test('an ended session\'s end state comes from its recorded events when there are some, else from its transcript', async () => {
  const claudeDir = await makeClaudeDir();
  const projectDir = join(claudeDir, 'projects', transcriptDirName('/w/repo'));
  await mkdir(projectDir);
  const ids = { cutOff: '11111111-1111-4111-8111-111111111111', failed: '22222222-2222-4222-8222-222222222222', plain: '33333333-3333-4333-8333-333333333333' };
  // Each transcript reads "finished" on its own: a prompt, then a reply.
  for (const id of Object.values(ids)) {
    await writeFile(join(projectDir, `${id}.jsonl`), [
      { type: 'user', origin: { kind: 'human' }, cwd: '/w/repo', message: { content: 'go' } },
      { type: 'assistant', cwd: '/w/repo', message: { content: [{ type: 'text', text: 'done' }] } },
    ].map(line).join('\n'));
  }
  const records = { [ids.cutOff]: { turn: 'running', at: 1 }, [ids.failed]: { turn: 'failed', error: 'rate_limit', at: 1 } };
  const provider = createClaudeProvider({ claudeDir, sessionEvents: { get: (id) => records[id] ?? null } });

  const sessions = await provider.endedSessions({ since: 0, liveSessionIds: new Set() });
  const byId = Object.fromEntries(sessions.map((s) => [s.sessionId, s]));
  assert.equal(byId[ids.cutOff].endState, 'interrupted');
  assert.equal(byId[ids.failed].endState, 'failed');
  assert.equal(byId[ids.failed].endError, 'rate_limit');
  assert.equal(byId[ids.plain].endState, 'finished');
  assert.equal(byId[ids.plain].endError, null);
});

test('how a session ended is read past a compaction\'s re-attached files, beyond the tail window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sy-ending-'));
  // A compaction ends with the summary and the files it attaches again: hundreds of KB, no conversation.
  const compaction = [
    line({ type: 'system', subtype: 'compact_boundary' }),
    line({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation.' } }),
    ...Array.from({ length: 5 }, () => line({ type: 'attachment', attachment: { content: 'x'.repeat(70_000) } })),
    line({ type: 'last-prompt' }),
  ];
  const write = async (name, turn) => {
    const file = join(dir, `${name}.jsonl`);
    await writeFile(file, [line({ type: 'user', origin: { kind: 'human' }, message: { content: 'build it' } }), ...turn.map(line), ...compaction].join('\n'));
    return file;
  };
  const finished = await write('finished', [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Built and tested.' }] } }]);
  const midTool = await write('mid-tool', [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }]);

  assert.equal((await summarizeFile(finished)).endState, 'finished');
  assert.equal((await summarizeFile(midTool)).endState, 'interrupted');
});

test('lastReplyText: the last reply in full, Markdown and all, however long and however far back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'switchyard-reply-'));
  const file = join(dir, 'reply.jsonl');
  const report = `**Summary:** ${'long '.repeat(400)}\n\n- \`a.js:1\` a blocker\n\n**Verdict:** \`Approve\``;
  const text = (t) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  const filler = Array.from({ length: 60 }, (_, i) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(4000) }] }, uuid: `f${i}` }));
  await writeFile(file, [
    line(text('An earlier reply.')),
    line(text(report)),
    line({ ...text('A subagent\'s reply.'), isSidechain: true }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } }),
    ...filler,
  ].join('\n'));
  assert.equal(await lastReplyText(file), report);
  await writeFile(file, line({ type: 'user', message: { role: 'user', content: 'hi' } }));
  assert.equal(await lastReplyText(file), null);
  await assert.rejects(lastReplyText(join(dir, 'missing.jsonl')));
});

// An API error Claude Code gave up on is written into the transcript as its own assistant message.
const apiError = (error) => ({
  type: 'assistant', isApiErrorMessage: true, error,
  message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: Request rejected (429)' }] },
});

test('a turn that stopped on an API error ended failed, with the error Claude reported', () => {
  assert.equal(classifyEnding([user('go'), apiError('rate_limit')]), 'failed');
  const summary = summarizeTranscript([user('go'), apiError('rate_limit')].map((e) => JSON.stringify(e)));
  assert.equal(summary.endState, 'failed');
  assert.equal(summary.endError, 'rate_limit');
  // Carried on after it: the error is over.
  const later = summarizeTranscript([user('go'), apiError('server_error'), user('again'), assistant([{ type: 'text', text: 'done' }])].map((e) => JSON.stringify(e)));
  assert.equal(later.endState, 'finished');
  assert.equal(later.endError, null);
});
