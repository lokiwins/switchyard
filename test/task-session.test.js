import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TYPED_BYTES, runInWindow } from '../src/task-session.js';

function fakeTmux() {
  const calls = [];
  return {
    calls,
    newWindow: async (options) => { calls.push(['new-window', options]); return { window: '@4', pane: '%7' }; },
    sendLine: async (pane, text) => { calls.push(['type', pane, text]); },
    killWindow: async (window) => { calls.push(['kill', window]); },
  };
}

test('runInWindow opens the window with the task in its environment, then types the command', async () => {
  const tmux = fakeTmux();
  const opened = await runInWindow(tmux, { name: 'shop-fix', cwd: '/w/shop-fix', command: 'claude "$SWITCHYARD_PROMPT"', prompt: 'Fix it' });
  assert.deepEqual(opened, { place: 'switchyard:shop-fix', window: '@4', pane: '%7' });
  assert.deepEqual(tmux.calls, [
    ['new-window', { session: 'switchyard', name: 'shop-fix', cwd: '/w/shop-fix', env: { SWITCHYARD_PROMPT: 'Fix it' } }],
    ['type', '%7', 'claude "$SWITCHYARD_PROMPT"'],
  ]);
});

test('runInWindow without a task sets no environment', async () => {
  const tmux = fakeTmux();
  await runInWindow(tmux, { name: 'shop', cwd: '/w/shop', command: 'claude' });
  assert.deepEqual(tmux.calls[0], ['new-window', { session: 'switchyard', name: 'shop', cwd: '/w/shop' }]);
});

test('runInWindow refuses a command too long to type, before opening a window: the terminal would cut it off', async () => {
  // A new shell's terminal keeps at most 1024 bytes of a line typed before the shell is ready (macOS).
  assert.ok(MAX_TYPED_BYTES < 1024);
  const tmux = fakeTmux();
  await assert.rejects(
    runInWindow(tmux, { name: 'shop', cwd: '/w/shop', command: `claude --settings '/${'x'.repeat(MAX_TYPED_BYTES)}'` }),
    (error) => error.status === 400 && /too long/.test(error.message),
  );
  assert.deepEqual(tmux.calls, []);
});
