import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTeams } from '../src/agents/claude-teams.js';

const LEAD = '11111111-2222-4333-8444-555555555555';

/** A team config shaped as Claude Code 2.1.337 writes it (values made up). */
function config({ name = 'session-11111111', leadSessionId = LEAD, members } = {}) {
  return {
    name,
    createdAt: 1_796_420_075_807,
    leadAgentId: `team-lead@${name}`,
    leadSessionId,
    leadProcess: { pid: 4242, pidSpace: 'host', claimedAt: 1_796_420_075_807 },
    members: members ?? [
      { agentId: `team-lead@${name}`, name: 'team-lead', agentType: 'team-lead', joinedAt: 1, tmuxPaneId: 'leader', cwd: '/w/shop', subscriptions: [], backendType: 'in-process' },
      { agentId: `writer@${name}`, name: 'writer', agentType: 'general-purpose', joinedAt: 2, tmuxPaneId: 'in-process', cwd: '/w/shop', subscriptions: [], backendType: 'in-process' },
      { agentId: `checker@${name}`, name: 'checker', agentType: 'reviewer', joinedAt: 3, tmuxPaneId: '%12', cwd: '/w/shop', subscriptions: [], backendType: 'tmux' },
    ],
  };
}

async function teamsDir(t, teams) {
  const dir = await mkdtemp(join(tmpdir(), 'sy-teams-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [folder, content] of Object.entries(teams)) {
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, 'config.json'), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

test('each live team, by its lead\'s session: its name and its teammates, the lead left out', async (t) => {
  const dir = await teamsDir(t, { 'session-11111111': config() });
  const teams = await readTeams(dir);
  assert.deepEqual([...teams.keys()], [LEAD]);
  assert.deepEqual(teams.get(LEAD), {
    name: 'session-11111111',
    members: [
      { name: 'writer', agentType: 'general-purpose', backend: 'in-process' },
      { name: 'checker', agentType: 'reviewer', backend: 'tmux' },
    ],
  });
});

test('no teams folder, or nothing in it, is no teams', async (t) => {
  assert.equal((await readTeams(join(tmpdir(), 'sy-no-such-teams-folder'))).size, 0);
  assert.equal((await readTeams(await teamsDir(t, {}))).size, 0);
});

test('what can\'t be read is left out, not guessed at: the format is Claude Code\'s own, and may change', async (t) => {
  const dir = await teamsDir(t, {
    broken: '{"name": "half',
    'no-lead': { ...config({ name: 'no-lead' }), leadSessionId: undefined },
    'no-members': { ...config({ name: 'no-members', leadSessionId: '22222222-2222-4333-8444-555555555555' }), members: 'nope' },
    'odd-members': config({ name: 'odd-members', leadSessionId: '33333333-2222-4333-8444-555555555555', members: [
      null, { agentType: 'x' }, { name: 'ok', agentType: 7, backendType: ['tmux'] }, { name: 'x'.repeat(500) },
    ] }),
  });
  const teams = await readTeams(dir);
  assert.deepEqual([...teams.keys()], ['22222222-2222-4333-8444-555555555555', '33333333-2222-4333-8444-555555555555']);
  assert.deepEqual(teams.get('22222222-2222-4333-8444-555555555555').members, []);
  const odd = teams.get('33333333-2222-4333-8444-555555555555').members;
  assert.deepEqual(odd[0], { name: 'ok', agentType: null, backend: null });
  assert.ok(odd[1].name.length <= 100);
  assert.equal(odd.length, 2);
});

test('watchTeams tells of a team starting, changing and ending, even when there was no teams folder yet', async (t) => {
  const { watchTeams } = await import('../src/agents/claude-teams.js');
  const claudeDir = await mkdtemp(join(tmpdir(), 'sy-claude-'));
  t.after(() => rm(claudeDir, { recursive: true, force: true }));
  let changes = 0;
  const stop = watchTeams(claudeDir, () => { changes += 1; }, { gatherMs: 10 });
  t.after(stop);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  const changed = async (step) => {
    const before = changes;
    await step();
    await settle();
    return changes > before;
  };

  // Other files in Claude's folder (its history, say) don't count.
  assert.equal(await changed(() => writeFile(join(claudeDir, 'history.jsonl'), 'x')), false);
  assert.equal(await changed(() => mkdir(join(claudeDir, 'teams', 'session-1'), { recursive: true })), true);
  assert.equal(await changed(() => writeFile(join(claudeDir, 'teams', 'session-1', 'config.json'), JSON.stringify(config()))), true);
  assert.equal(await changed(() => writeFile(join(claudeDir, 'teams', 'session-1', 'config.json'), JSON.stringify(config({ members: [] })))), true);
  assert.equal(await changed(() => rm(join(claudeDir, 'teams', 'session-1'), { recursive: true })), true);
});

test('a team with what its hooks told: its tasks, and each teammate\'s state; a roster alone is left as it is', async () => {
  const { withActivity } = await import('../shared/agent-teams.ts');
  const team = { name: 'session-1', members: [{ name: 'writer', agentType: null, backend: 'in-process' }, { name: 'checker', agentType: null, backend: 'in-process' }] };
  assert.deepEqual(withActivity(team, null), team);
  assert.deepEqual(withActivity(team, {
    tasks: [{ id: '1', subject: 'Write HELLO.md', owner: 'writer', done: true }],
    // "Explore" is a plain subagent of the lead's, not a teammate: it isn't shown.
    teammates: { writer: { state: 'idle', at: 4000 }, Explore: { state: 'working', at: 3000 } },
  }), {
    name: 'session-1',
    members: [{ name: 'writer', agentType: null, backend: 'in-process', state: 'idle' }, { name: 'checker', agentType: null, backend: 'in-process', state: null }],
    tasks: [{ id: '1', subject: 'Write HELLO.md', owner: 'writer', done: true }],
  });
});
