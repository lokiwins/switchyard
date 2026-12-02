import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskFilesIn } from '../src/task-files.js';

function folderWith(names) {
  const folder = join(mkdtempSync(join(tmpdir(), 'switchyard-task-files-')), 'leads');
  mkdirSync(folder);
  for (const name of names) writeFileSync(join(folder, name), '{}');
  return folder;
}

const A = 'sy-aaaaaa';
const B = 'sy-bbbbbb';

test("forgetting a task removes its files and nobody else's", async () => {
  const folder = folderWith([`${A}.mcp.json`, `${A}.settings.json`, `${B}.mcp.json`]);
  await taskFilesIn(folder).forget(A);
  assert.deepEqual(readdirSync(folder), [`${B}.mcp.json`]);
});

test('forgetting a task that has no files, or a folder not made yet, is fine', async () => {
  const folder = folderWith([`${B}.mcp.json`]);
  await taskFilesIn(folder).forget(A);
  await taskFilesIn(join(folder, 'not-made')).forget(A);
  assert.deepEqual(readdirSync(folder), [`${B}.mcp.json`]);
});

test('keeping only some tasks removes every other task\'s files, and leaves files that are not a task\'s', async () => {
  const folder = folderWith([`${A}.mcp.json`, `${A}.settings.json`, `${B}.settings.json`, 'README']);
  const removed = await taskFilesIn(folder).keepOnly(new Set([B]));
  assert.deepEqual(readdirSync(folder).sort(), ['README', `${B}.settings.json`]);
  assert.equal(removed, 2);
  assert.equal(await taskFilesIn(join(folder, 'not-made')).keepOnly(new Set()), 0);
});

test('a task id is checked, so nothing outside the folder can be named', async () => {
  await assert.rejects(taskFilesIn(folderWith([])).forget('../mcp-secret'), /task id/);
});

test('the paths of one kind of file, by task: a lead\'s MCP config, say', async () => {
  const folder = folderWith([`${A}.mcp.json`, `${A}.settings.json`, `${B}.settings.json`, 'README', 'x.mcp.json']);
  assert.deepEqual(await taskFilesIn(folder).pathsOf('mcp'), new Map([[A, join(folder, `${A}.mcp.json`)]]));
  assert.deepEqual(await taskFilesIn(join(folder, 'not-made')).pathsOf('mcp'), new Map());
});
