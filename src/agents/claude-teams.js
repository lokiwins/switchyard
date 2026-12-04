import { existsSync, watch } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { teamFromConfig } from '../../shared/agent-teams.ts';

/*
 * Claude Code's agent teams (an experimental feature): each live team has a folder of its own in
 * <claude dir>/teams, with a config.json naming its lead's session and its members. See shared/agent-teams.ts.
 */

async function readConfig(file) {
  try {
    return teamFromConfig(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    // Half-written as Claude Code updates it, or removed as its lead exits: there's no team to show from it now.
    return null;
  }
}

/**
 * The live teams in `teamsDir`, by their lead's session id.
 * @param {string} teamsDir
 * @returns {Promise<Map<string, import('../../shared/agent-teams.ts').AgentTeam>>}
 */
export async function readTeams(teamsDir) {
  const folders = await readdir(teamsDir, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(folders.filter((f) => f.isDirectory()).map((f) => readConfig(join(teamsDir, f.name, 'config.json'))));
  return new Map(found.filter((f) => f !== null).map(({ leadSessionId, team }) => [leadSessionId, team]));
}

// Changes within this long of the first go out as one (a team's folder and config appear together).
const GATHER_MS = 50;
const TEAMS = 'teams';

/**
 * Call `onChange` when a team starts, changes (a teammate joins, say) or ends: a recursive watch on
 * <claudeDir>/teams, as team configs sit a folder down. Until that folder exists (no team has run yet),
 * Claude's folder is watched for it alone, since its history and other files there change all the time.
 * Returns a function that stops watching. A folder that can't be watched is left to the page's poll.
 * @param {string} claudeDir
 * @param {() => void} onChange
 * @param {{ gatherMs?: number, onError?: (error: unknown) => void }} [options]
 */
export function watchTeams(claudeDir, onChange, { gatherMs = GATHER_MS, onError = () => {} } = {}) {
  const teamsDir = join(claudeDir, TEAMS);
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const changed = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, gatherMs);
  };
  /** @type {import('node:fs').FSWatcher | null} */
  let teamsWatcher = null;
  /** @type {import('node:fs').FSWatcher | null} */
  let parentWatcher = null;
  const open = (dir, options, listener) => {
    try {
      const watcher = watch(dir, options, listener);
      watcher.on('error', onError);
      return watcher;
    } catch (error) {
      onError(error);
      return null;
    }
  };
  const watchTeamsDir = () => {
    if (teamsWatcher || !existsSync(teamsDir)) return;
    teamsWatcher = open(teamsDir, { recursive: true, persistent: false }, changed);
    teamsWatcher?.on('close', () => { teamsWatcher = null; });
  };
  parentWatcher = open(claudeDir, { persistent: false }, (_type, filename) => {
    if (filename !== TEAMS) return;
    // Made or removed: watch it if it's there now, and tell of it either way.
    if (!existsSync(teamsDir)) teamsWatcher?.close();
    watchTeamsDir();
    changed();
  });
  watchTeamsDir();
  return () => {
    if (timer) clearTimeout(timer);
    teamsWatcher?.close();
    parentWatcher?.close();
  };
}
