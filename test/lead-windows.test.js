import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LEAD_TAG, createLeadWindows } from '../src/lead-windows.js';

const tmuxWith = (panes) => {
  const asked = [];
  return { asked, taggedPanes: async (session, tag) => { asked.push([session, tag]); return panes; } };
};

test('each lead window, by the task it leads: where it is, and whether its lead still runs or is back at the shell', async () => {
  const tmux = tmuxWith([
    { window: '@4', name: 'shop-sy-a', pane: '%7', command: 'uv', value: 'sy-aaaaaa' },
    { window: '@6', name: 'shop-sy-c', pane: '%9', command: 'zsh', value: 'sy-cccccc' },
    { window: '@7', name: 'shop-sy-d', pane: '%10', command: '-bash', value: 'sy-dddddd' },
  ]);
  const windows = await createLeadWindows({ tmux }).list();
  assert.deepEqual(tmux.asked, [['switchyard', LEAD_TAG]]);
  assert.deepEqual([...windows.entries()], [
    ['sy-aaaaaa', { window: '@4', pane: '%7', place: 'switchyard:shop-sy-a', running: true }],
    ['sy-cccccc', { window: '@6', pane: '%9', place: 'switchyard:shop-sy-c', running: false }],
    ['sy-dddddd', { window: '@7', pane: '%10', place: 'switchyard:shop-sy-d', running: false }],
  ]);
});

test('a window whose tag isn\'t a task id is left out', async () => {
  const windows = await createLeadWindows({ tmux: tmuxWith([{ window: '@4', name: 'x', pane: '%7', command: 'uv', value: 'not an id' }]) }).list();
  assert.equal(windows.size, 0);
});

test('running counts the leads still running', async () => {
  const tmux = tmuxWith([
    { window: '@4', name: 'a', pane: '%7', command: 'uv', value: 'sy-aaaaaa' },
    { window: '@5', name: 'b', pane: '%8', command: 'python3.14', value: 'sy-bbbbbb' },
    { window: '@6', name: 'c', pane: '%9', command: 'zsh', value: 'sy-cccccc' },
  ]);
  assert.deepEqual(await createLeadWindows({ tmux }).running(), ['switchyard:a', 'switchyard:b']);
});
