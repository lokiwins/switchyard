import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { TASK_ID } from './task-hub.js';

/*
 * A folder of files a task's Claude starts with, each named for its task
 * (`<task id>.<kind>.json`): a lead's MCP config, with its token, and its
 * settings (see lead-access.js), a worker's settings (see worker-launch.js).
 * They're only needed while the task is open, so closing or deleting a task
 * removes its files, and startup removes those of tasks that aren't open.
 */

const idOf = (name) => name.split('.')[0];

const missing = (error) => error.code === 'ENOENT';

/** The task files in `folder`. */
export function taskFilesIn(folder) {
  async function names() {
    try {
      return await readdir(folder);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }

  return {
    /** Remove task `id`'s files. */
    async forget(id) {
      if (!TASK_ID.pattern.test(id)) throw new Error('Task files are named for a task id');
      const mine = (await names()).filter((name) => idOf(name) === id);
      await Promise.all(mine.map((name) => rm(join(folder, name), { force: true })));
    },

    /** Each task's `<id>.<kind>.json` path, by task id: a lead's MCP config is kind "mcp". */
    async pathsOf(kind) {
      const suffix = `.${kind}.json`;
      const ofKind = (await names()).filter((name) => name.endsWith(suffix) && TASK_ID.pattern.test(name.slice(0, -suffix.length)));
      return new Map(ofKind.map((name) => [name.slice(0, -suffix.length), join(folder, name)]));
    },

    /** Remove every task's files but those of the tasks in `ids` (a Set); resolves to how many went. Other files stay. */
    async keepOnly(ids) {
      const stale = (await names()).filter((name) => TASK_ID.pattern.test(idOf(name)) && !ids.has(idOf(name)));
      await Promise.all(stale.map((name) => rm(join(folder, name), { force: true })));
      return stale.length;
    },
  };
}
