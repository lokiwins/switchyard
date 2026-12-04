import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TEAM_EVENTS, createTeamEvents } from '../src/team-events.js';

const LEAD = '41798a11-47c2-4b01-a2de-0afde0d300a7';
const OTHER = '51798a11-47c2-4b01-a2de-0afde0d300a7';

// As Claude Code 2.1.337 sent them in a sandbox team run (descriptions shortened): every one carries the lead's session id.
const RUN = [
  { session_id: LEAD, hook_event_name: 'TaskCreated', task_id: '1', task_subject: 'Write HELLO.md', task_description: 'Create HELLO.md' },
  { session_id: LEAD, hook_event_name: 'SubagentStart', agent_id: 'awriter-4ff484dbc2b16a4d', agent_type: 'writer' },
  { session_id: LEAD, hook_event_name: 'TaskCompleted', agent_id: 'awriter-4ff484dbc2b16a4d', agent_type: 'writer', task_id: '1', task_subject: 'Write HELLO.md', teammate_name: 'writer', team_name: 'session-41798a11' },
  { session_id: LEAD, hook_event_name: 'TeammateIdle', agent_id: 'awriter-4ff484dbc2b16a4d', agent_type: 'writer', teammate_name: 'writer', team_name: 'session-41798a11' },
];

test('the team hooks are the documented ones, plus SubagentStart, which says a teammate has started work', () => {
  assert.deepEqual([...TEAM_EVENTS].sort(), ['SubagentStart', 'TaskCompleted', 'TaskCreated', 'TeammateIdle']);
});

test('a team\'s tasks and its teammates\' states, by its lead\'s session, as the hooks tell them', () => {
  let time = 1000;
  const events = createTeamEvents({ now: () => time });
  events.record(RUN[0]);
  assert.deepEqual(events.get(LEAD), { tasks: [{ id: '1', subject: 'Write HELLO.md', owner: null, done: false }], teammates: {} });
  time = 2000;
  events.record(RUN[1]);
  assert.deepEqual(events.get(LEAD).teammates, { writer: { state: 'working', at: 2000 } });
  time = 3000;
  events.record(RUN[2]);
  assert.deepEqual(events.get(LEAD).tasks, [{ id: '1', subject: 'Write HELLO.md', owner: 'writer', done: true }]);
  time = 4000;
  events.record(RUN[3]);
  assert.deepEqual(events.get(LEAD).teammates, { writer: { state: 'idle', at: 4000 } });
  assert.equal(events.get(OTHER), null);
});

test('other events, other sessions\' plain subagents, and inputs that aren\'t as expected change nothing', () => {
  const events = createTeamEvents();
  for (const input of [
    { session_id: LEAD, hook_event_name: 'Stop' },
    { session_id: LEAD, hook_event_name: 'SubagentStart', agent_id: 'ab2a609a8af0c1170', agent_type: '' },
    { session_id: 'not-a-session', hook_event_name: 'TaskCreated', task_id: '1', task_subject: 'x' },
    { session_id: LEAD, hook_event_name: 'TaskCreated', task_subject: 'no id' },
    { session_id: LEAD, hook_event_name: 'TeammateIdle' },
    null,
  ]) events.record(input);
  assert.equal(events.get(LEAD), null);
});

test('a task first heard of as completed is kept, and long text is cut', () => {
  const events = createTeamEvents();
  events.record({ session_id: LEAD, hook_event_name: 'TaskCompleted', task_id: '7', task_subject: 's'.repeat(1000), teammate_name: 'w'.repeat(500) });
  const [task] = events.get(LEAD).tasks;
  assert.equal(task.done, true);
  assert.ok(task.subject.length <= 200);
  assert.ok(task.owner.length <= 100);
});

test('a team keeps its newest tasks when it has a great many', () => {
  const events = createTeamEvents();
  for (let i = 1; i <= 120; i += 1) events.record({ session_id: LEAD, hook_event_name: 'TaskCreated', task_id: String(i), task_subject: `task ${i}` });
  const { tasks } = events.get(LEAD);
  assert.equal(tasks.length, 100);
  assert.equal(tasks.at(-1).id, '120');
});

test('a team not heard from in a while is forgotten', () => {
  let time = 0;
  const events = createTeamEvents({ now: () => time, idleMs: 1000 });
  events.record(RUN[0]);
  time = 5000;
  events.record({ session_id: OTHER, hook_event_name: 'TaskCreated', task_id: '1', task_subject: 'x' });
  assert.equal(events.get(LEAD), null);
});
