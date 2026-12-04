import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOGIN_PATH, runInLoginShell } from '../src/login-shell.js';

test('runs the command in your shell as a login and interactive shell, from the PATH a new tab starts with', async () => {
  const calls = [];
  const exec = async (cmd, args, options) => { calls.push({ cmd, args, options }); return 'ok'; };
  assert.equal(await runInLoginShell('codex --version', { shell: '/bin/zsh', exec, timeout: 5000 }), 'ok');
  assert.equal(calls[0].cmd, '/bin/zsh');
  assert.deepEqual(calls[0].args, ['-l', '-i', '-c', 'codex --version']);
  assert.equal(calls[0].options.env.PATH, LOGIN_PATH);
  assert.equal(calls[0].options.timeout, 5000);
});

test('finds what your profile puts on PATH, though switchyard\'s own PATH lacks it', async (t) => {
  const { mkdtemp, mkdir, writeFile, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'sy-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'bin'));
  await writeFile(join(home, 'bin', 'fake-tool'), '#!/bin/sh\necho fake-tool 1.0\n');
  await chmod(join(home, 'bin', 'fake-tool'), 0o755);
  await writeFile(join(home, '.bash_profile'), `export PATH="${join(home, 'bin')}:$PATH"\n`);
  const env = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
  assert.match(await runInLoginShell('fake-tool', { shell: '/bin/bash', env }), /fake-tool 1\.0/);
  await assert.rejects(runInLoginShell('not-a-tool-here', { shell: '/bin/bash', env }), /command not found/);
});
