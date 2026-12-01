import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionError } from '../src/errors.js';
import { errorReply } from '../src/http-errors.js';
import { createLogger } from '../src/log.js';

const capture = (logged) => createLogger({ write: (text) => logged.push(text) });

test('an ActionError is sent as it is: its status, and its message for the page to show', () => {
  const logged = [];
  const reply = errorReply(new ActionError(409, 'That task is done; Reopen it first'), { label: '/api/x', logger: capture(logged) });
  assert.deepEqual(reply, { status: 409, body: { success: false, error: 'That task is done; Reopen it first' } });
  assert.deepEqual(logged, [], 'an expected refusal is not logged');
});

test('any other error is logged in full, and the page is told only that something went wrong', () => {
  const logged = [];
  const error = new Error('ENOENT: no such file or directory, open \'/Users/me/.config/switchyard/secret.json\'');
  const reply = errorReply(error, { label: '/api/hub/tasks/create', logger: capture(logged) });
  assert.equal(reply.status, 500);
  assert.equal(reply.body.success, false);
  assert.doesNotMatch(reply.body.error, /ENOENT|\/Users\//);
  assert.match(reply.body.error, /log/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /\[switchyard\] \/api\/hub\/tasks\/create: Error: ENOENT.*secret\.json/s, 'the log has the label and the stack');
});

test('a thrown non-Error is still logged and replied to', () => {
  const logged = [];
  const reply = errorReply('plain string', { label: '/api/y', logger: capture(logged) });
  assert.equal(reply.status, 500);
  assert.match(logged[0], /plain string/);
});
