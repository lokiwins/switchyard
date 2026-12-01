import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJsonFile } from '../src/json-store.js';
import { createLogger } from '../src/log.js';

const NOW = Date.UTC(2026, 11, 1, 9, 30);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'switchyard-store-'));
  const warnings = [];
  const store = createJsonFile(dir, 'tasks.json', { now: () => NOW, logger: createLogger({ write: (text) => warnings.push(text) }) });
  return { dir, store, warnings, file: join(dir, 'tasks.json') };
}

test('a missing file reads as empty, with no warning', async () => {
  const { store, warnings } = setup();
  assert.deepEqual(await store.read(), {});
  assert.deepEqual(warnings, []);
});

test('what was written reads back', async () => {
  const { store } = setup();
  await store.write({ tasks: [{ id: 'sy-1' }] });
  assert.deepEqual(await store.read(), { tasks: [{ id: 'sy-1' }] });
});

test('a damaged file is moved aside before reading as empty, so the next write cannot destroy it', async () => {
  const { dir, store, warnings, file } = setup();
  writeFileSync(file, '{"tasks": [{"id": "sy-1"}');

  assert.deepEqual(await store.read(), {});
  await store.write({ tasks: [] });

  const kept = readdirSync(dir).filter((name) => name.startsWith('tasks.json.damaged-'));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(dir, kept[0]), 'utf8'), '{"tasks": [{"id": "sy-1"}');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { tasks: [] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`tasks\\.json.*${kept[0].replaceAll('.', '\\.')}`));
});

test('a file that is valid JSON but not an object is also moved aside', async () => {
  const { dir, store, warnings, file } = setup();
  writeFileSync(file, '[1, 2]');
  assert.deepEqual(await store.read(), {});
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('tasks.json.damaged-')).length, 1);
  assert.equal(warnings.length, 1);
});

test('a file that cannot be read for another reason throws instead of reading as empty', async () => {
  const { store, file } = setup();
  mkdirSync(file);
  await assert.rejects(store.read(), (error) => error.code === 'EISDIR');
});
