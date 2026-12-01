import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Run a command without a shell and resolve with stdout.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number, encoding?: BufferEncoding | 'buffer' }} [options]
 */
export function run(cmd, args, { cwd, env, timeout = DEFAULT_TIMEOUT_MS, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env, timeout, encoding, maxBuffer: MAX_BUFFER_BYTES }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(' ')} failed: ${String(stderr || err.message).trim()}`));
        return;
      }
      resolve(stdout);
    });
  });
}

/** Map over items with at most `limit` promises in flight, preserving order. */
export async function mapLimit(items, limit, fn) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
