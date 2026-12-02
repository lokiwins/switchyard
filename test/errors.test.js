import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionError, codeOf, messageOf } from '../src/errors.js';

test("what went wrong is an Error's message, or whatever else was thrown, as text", () => {
  assert.equal(messageOf(new Error('gh exited with 1')), 'gh exited with 1');
  assert.equal(messageOf(new ActionError(409, 'That task is done')), 'That task is done');
  assert.equal(messageOf('a plain string'), 'a plain string');
  assert.equal(messageOf(undefined), 'undefined');
});

test("a system error's code, and nothing for anything else", () => {
  const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });
  assert.equal(codeOf(missing), 'ENOENT');
  assert.equal(codeOf(new Error('plain')), undefined);
  assert.equal(codeOf({ code: 'ENOENT' }), undefined, 'not an Error');
  assert.equal(codeOf(null), undefined);
});
