import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * Loading config.json at startup. Where the file is comes from the
 * environment when config.js is first imported, so each case runs in its own
 * process with its own environment.
 */

const CONFIG_JS = new URL('../src/config.js', import.meta.url).href;

function load(env, { file } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'switchyard-config-'));
  const config = join(dir, 'config.json');
  if (file !== undefined) writeFileSync(config, typeof file === 'string' ? file : JSON.stringify(file));
  const { PORT: _port, SWITCHYARD_ROOTS: _roots, ...rest } = process.env;
  const script = `import(${JSON.stringify(CONFIG_JS)}).then((m) => { try { const c = m.loadConfig(); console.log(JSON.stringify({ port: c.port, roots: c.roots, claudeDir: c.claudeDir, app: c.settings.terminal.app })); } catch (error) { console.log(JSON.stringify({ error: error.message })); } });`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...rest, SWITCHYARD_CONFIG: config, HOME: dir, ...env }, encoding: 'utf8',
  });
  return { dir, config, result: JSON.parse(out) };
}

function folder(name) {
  const dir = join(mkdtempSync(join(tmpdir(), 'switchyard-roots-')), name);
  mkdirSync(dir);
  return dir;
}

test("config.json's port, roots, Claude folder and settings are used", () => {
  const code = folder('code');
  const { result } = load({}, { file: { port: 4600, roots: [code], claudeDir: '/opt/claude', terminal: { app: 'Terminal' } } });
  assert.deepEqual(result, { port: 4600, roots: [code], claudeDir: '/opt/claude', app: 'Terminal' });
});

test('PORT and SWITCHYARD_ROOTS win over the file; roots that do not exist are left out', () => {
  const code = folder('code');
  const { result } = load({ PORT: '4700', SWITCHYARD_ROOTS: `${code}:/no/such/folder` }, { file: { port: 4600, roots: ['/elsewhere'] } });
  assert.equal(result.port, 4700);
  assert.deepEqual(result.roots, [code]);
});

test('with nothing set, the defaults: port 4477, ~/.claude, and the usual folders that exist', () => {
  const { dir, result } = load({}, {});
  // HOME is the test's own folder, where none of ~/work, ~/code… exist yet.
  assert.equal(result.error, 'No repository roots found. Set "roots" in config.json or SWITCHYARD_ROOTS.');
  mkdirSync(join(dir, 'code'));
  mkdirSync(join(dir, 'work'));
  const again = load({ HOME: dir });
  assert.deepEqual(again.result, { port: 4477, roots: [join(dir, 'work'), join(dir, 'code')], claudeDir: join(dir, '.claude'), app: again.result.app });
});

test('a config.json that is not JSON stops startup, naming the file', () => {
  const { config, result } = load({ SWITCHYARD_ROOTS: folder('code') }, { file: '{ "port": 4600,' });
  assert.match(result.error, new RegExp(`^Could not parse ${config.replaceAll('.', '\\.')}`));
});

test('a setting that is wrong stops startup with what is wrong', () => {
  const { result } = load({ SWITCHYARD_ROOTS: folder('code') }, { file: { terminal: { app: 'Konsole' } } });
  assert.match(result.error, /terminal\.app/);
});
