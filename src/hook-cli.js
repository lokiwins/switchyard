import { join } from 'node:path';
import { loadConfig } from './config.js';
import { hookUrl, installedHooks, isHookInstalled, readClaudeSettings, withHook, withoutHook, writeClaudeSettings } from './claude-hook.js';

/*
 * npm run hook -- install | remove | status
 * Adds or removes the Claude Code hooks that let you answer permission prompts from switchyard, and show
 * an agent team's tasks and which teammates are working.
 */

const COMMANDS = {
  install: (settings, port) => withHook(settings, port),
  remove: (settings, port) => withoutHook(settings, port),
};

async function main(command = 'status') {
  const { port, claudeDir } = loadConfig();
  const file = join(claudeDir, 'settings.json');
  const settings = await readClaudeSettings(file);
  const update = COMMANDS[command];
  if (command !== 'status' && !update) throw new Error('Usage: npm run hook -- install | remove | status');
  if (update) {
    const next = update(settings, port);
    if (next !== settings) await writeClaudeSettings(file, next);
  }
  const now = update ? update(settings, port) : settings;
  const teamHooks = installedHooks(now, port).filter((event) => event !== 'PermissionRequest');
  process.stdout.write([
    isHookInstalled(now, port)
      ? `Permission prompts go to switchyard (${hookUrl(port)}), set in ${file}.`
      : `Permission prompts are not sent to switchyard (no hook in ${file}).`,
    teamHooks.length > 0
      ? `Agent teams tell switchyard their tasks and who's working (${teamHooks.join(', ')}).`
      : 'Agent teams don\'t tell switchyard their tasks (no team hooks).',
    ...(update && now !== settings ? ['Sessions already running pick this up on their own.'] : []),
  ].join('\n') + '\n');
}

main(process.argv[2]).catch((error) => {
  process.stderr.write(`switchyard: ${error.message}\n`);
  process.exit(1);
});
