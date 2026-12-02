import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './log.js';
import { codeOf } from './errors.js';

/*
 * switchyard's own files, outside the checkout: the task tools' token and
 * your tasks. The folder and files are readable by you alone.
 */

/** $XDG_CONFIG_HOME/switchyard, or ~/.config/switchyard. */
export function defaultStoreDir(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'switchyard');
}

/** Write `text` to `file` in `dir`, readable by you alone: the folder made (and kept) 0700, the file written whole, then moved into place, so a crash never leaves half a file. */
export async function writePrivateFile(dir, file, text) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, file);
}

const isPlainObject = (data) => Boolean(data) && typeof data === 'object' && !Array.isArray(data);

/** The JSON object in `text`, or undefined when it is not one. */
function parseObject(text) {
  try {
    const data = JSON.parse(text);
    return isPlainObject(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One JSON file in `dir`, written whole. A missing file reads as {}. A damaged one
 * (not JSON, or not an object) is moved aside to `<name>.damaged-<time>` with a
 * warning before reading as {}, so the next write cannot destroy what it held.
 * Any other read error (permissions, say) is thrown, never mistaken for empty.
 */
export function createJsonFile(dir, name, { now = Date.now, logger = log } = {}) {
  const file = join(dir, name);

  async function moveAside() {
    const aside = `${file}.damaged-${new Date(now()).toISOString().replaceAll(':', '-')}`;
    try {
      await rename(file, aside);
      logger.warn(`reading ${name}`, `${file} was damaged; it was moved to ${aside} and is started afresh`);
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error; // another read already moved it
    }
  }

  return {
    async read() {
      let text;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return {};
        throw error;
      }
      const data = parseObject(text);
      if (data) return data;
      await moveAside();
      return {};
    },
    write: (data) => writePrivateFile(dir, file, `${JSON.stringify(data, null, 2)}\n`),
  };
}
