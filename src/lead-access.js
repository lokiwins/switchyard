import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LEAD_HARNESS_IDS, isLeadHarness } from '../shared/lead-harnesses.ts';
import { writePrivateFile as writePrivate } from './json-store.js';
import { taskFilesIn } from './task-files.js';
import { TASK_ID } from './task-hub.js';

/*
 * Who may use switchyard's MCP tools: a Claude started as a task's lead.
 * Its token is the task's id signed with a secret only this machine's
 * switchyard knows (kept in a file readable by you alone), so it names the
 * one task whose workers it may start, survives a restart, and needs no
 * list of tokens kept anywhere. The token reaches Claude in a config file,
 * also readable by you alone, never on a command line where the screen or
 * ps would show it. A settings file beside it lets Claude use switchyard's
 * tools without asking, so a lead hands out work by itself; the prompts of
 * the workers it starts still come to you. Like the rest of switchyard, this keeps out web
 * pages and other users, not programs running as you: those can read the
 * secret, as they can your files.
 */

const SECRET_FILE = 'mcp-secret';
const LEADS_DIR = 'leads';
const SECRET_BYTES = 32;
const SECRET_PATTERN = /^[0-9a-f]{64}$/;
const BEARER = /^Bearer (\S+)$/;
// The leads switchyard runs itself besides Claude (see shared/lead-harnesses.ts) are each noted beside their config
// as <task id>.<harness>.json. A Codex lead also gets its token as a header file, <task id>.headers.json, which Codex
// reads itself (see codex-lead.js).
const CODEX = 'codex';

/** The settings a lead's Claude is started with: every tool of switchyard's MCP server allowed, in any permission mode. */
export const LEAD_SETTINGS = Object.freeze({ permissions: Object.freeze({ allow: Object.freeze(['mcp__switchyard']) }) });

/** This switchyard's MCP server, which every lead is given. */
export const mcpUrlFor = (port) => `http://127.0.0.1:${port}/mcp`;

const authorization = (token) => ({ Authorization: `Bearer ${token}` });

/** The MCP config a lead's Claude is started with: this switchyard's /mcp, with the lead's token. */
export function mcpConfigFor({ port, token }) {
  return { mcpServers: { switchyard: { type: 'http', url: mcpUrlFor(port), headers: authorization(token) } } };
}

const sign = (secret, id) => createHmac('sha256', secret).update(id).digest('hex');
const asJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * @param {{ dir: string, port: number, withHooks?: (settings: object) => object }} deps `dir` is switchyard's own
 *   folder (see json-store.js); `withHooks` adds the session event hooks (see session-events.js).
 */
export function createLeadAccess({ dir, port, withHooks = (settings) => settings }) {
  /** @type {Promise<string> | null} */
  let secretLoad = null;

  /** The signing secret: read from its file, or made and saved the first time (when there's no file). */
  async function loadSecret() {
    const file = join(dir, SECRET_FILE);
    const saved = await readFile(file, 'utf8').then((text) => text.trim(), (error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (saved !== null) {
      // Replacing it would sign every running lead out; leave it for you to look at.
      if (!SECRET_PATTERN.test(saved)) throw new Error(`${file} is damaged; delete it to make a new one (running leads will need starting again)`);
      return saved;
    }
    const made = randomBytes(SECRET_BYTES).toString('hex');
    await writePrivate(dir, file, `${made}\n`);
    return made;
  }

  /** Loaded once, so two first calls agree on it; a failed load is tried again next time. */
  const getSecret = () => {
    secretLoad ??= loadSecret().catch((error) => {
      secretLoad = null;
      throw error;
    });
    return secretLoad;
  };

  async function tokenFor(id) {
    if (!TASK_ID.pattern.test(id)) throw new Error('A lead token is for a task id');
    return `${id}.${sign(await getSecret(), id)}`;
  }

  const files = taskFilesIn(join(dir, LEADS_DIR));

  return {
    tokenFor,

    /** The leads' files (see task-files.js): removed when their task closes. */
    files,

    /** Each lead's MCP config file, by task id: its path only, for a lead you run yourself to load. */
    configPaths: () => files.pathsOf('mcp'),

    /** The task id an Authorization header's token leads, or null when it's missing or not one this switchyard signed. */
    async leadFrom(header) {
      const [, token] = BEARER.exec(header ?? '') ?? [];
      const [id, signature, ...rest] = (token ?? '').split('.');
      if (!id || !signature || rest.length > 0 || !TASK_ID.pattern.test(id)) return null;
      const expected = Buffer.from(sign(await getSecret(), id));
      const given = Buffer.from(signature);
      return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
    },

    /**
     * Write the files a lead's Claude starts with: its MCP config (with its token) and its settings.
     * Resolves to their paths, for `claude --mcp-config` and `--settings`. With `harness` (a lead switchyard runs
     * itself: Pydantic AI or Codex), a note of it beside them too, kept while the task is open, so its task shows it;
     * for Codex, also `mcpHeaders`, the token as the headers Codex sends.
     * @param {string} id
     * @param {{ harness?: string }} [options]
     * @returns {Promise<{ mcpConfig: string, settings: string, mcpHeaders?: string }>}
     */
    async writeConfig(id, { harness } = {}) {
      if (!TASK_ID.pattern.test(id)) throw new Error('A lead config is for a task id');
      if (harness !== undefined && !isLeadHarness(harness)) {
        throw new Error(`A lead's harness is one of: ${LEAD_HARNESS_IDS.join(', ')}`);
      }
      const leads = join(dir, LEADS_DIR);
      const token = await tokenFor(id);
      const mcpConfig = join(leads, `${id}.mcp.json`);
      const settings = join(leads, `${id}.settings.json`);
      await writePrivate(leads, mcpConfig, asJson(mcpConfigFor({ port, token })));
      await writePrivate(leads, settings, asJson(withHooks(LEAD_SETTINGS)));
      if (harness) await writePrivate(leads, join(leads, `${id}.${harness}.json`), asJson({ harness }));
      if (harness !== CODEX) return { mcpConfig, settings };
      const mcpHeaders = join(leads, `${id}.headers.json`);
      await writePrivate(leads, mcpHeaders, asJson(authorization(token)));
      return { mcpConfig, settings, mcpHeaders };
    },

    /** The open tasks led by a lead switchyard runs itself (see shared/lead-harnesses.ts), running or not: task id → harness. */
    async harnessLeads() {
      const each = await Promise.all(LEAD_HARNESS_IDS.map(async (harness) => [...(await files.pathsOf(harness)).keys()].map((id) => [id, harness])));
      return new Map(/** @type {[string, string][]} */ (each.flat()).sort(([a], [b]) => a.localeCompare(b)));
    },
  };
}
