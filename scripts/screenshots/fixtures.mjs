/*
 * Builds the world in fixture-data.mjs on disk under a throwaway HOME: git
 * repos with worktrees under ~/code, Claude Code's session registry and
 * transcripts under ~/.claude, a `gh` stub on PATH, and a sleeping process
 * standing in for each running session. switchyard then runs against it
 * unchanged, with no network and none of your own data.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLICKUP, ISSUES, PLAN, PLAN_FILE, REPOS, SESSIONS, VIEWER, hubTasks, pullRequests,
} from './fixture-data.mjs';
import { startFakeClickUp } from './fake-clickup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = '/hooks/permission-request';
const minutes = (n) => n * 60_000;
// The tmux session the dialog sessions run in, named as New task names its own.
const TMUX_SESSION = 'switchyard';
const PANE_SIZE = ['-x', '110', '-y', '32'];

function writeFiles(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function makeGit(env) {
  return (cwd, args, date) => execFileSync('git', [
    '-c', 'user.name=dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, env: date ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : env, encoding: 'utf8' }).trim();
}

/** Each repo with its worktrees; returns branch -> tip commit, for the PRs' headRefOid. */
function buildRepos(code, git, now) {
  const tips = new Map();
  const sessionFiles = (folder) => Object.assign({}, ...SESSIONS.filter((s) => s.worktree === folder).map((s) => s.files ?? {}));
  for (const repo of REPOS) {
    const main = join(code, repo.name);
    mkdirSync(main, { recursive: true });
    writeFiles(main, repo.files);
    git(main, ['init', '-q', '-b', 'main']);
    git(main, ['remote', 'add', 'origin', `https://github.com/${repo.github}.git`]);
    git(main, ['add', '-A']);
    git(main, ['commit', '-q', '-m', 'Initial commit'], new Date(now - minutes(60 * 24 * 10)).toISOString());
    for (const wt of repo.worktrees) {
      const path = join(code, `${repo.name}-${wt.suffix}`);
      git(main, ['worktree', 'add', '-q', '-b', wt.branch, path]);
      writeFiles(path, { [`notes/${wt.suffix}.md`]: `# ${wt.branch}\n`, ...sessionFiles(`${repo.name}-${wt.suffix}`) });
      git(path, ['add', '-A']);
      git(path, ['commit', '-q', '-m', `Work on ${wt.branch}`], new Date(now - minutes(wt.commitMinutesAgo)).toISOString());
      tips.set(`${repo.github}#${wt.branch}`, git(path, ['rev-parse', 'HEAD']));
      if (wt.dirty) writeFiles(path, { 'src/auth/redirect.js': 'export const AFTER_LOGIN = next;\n' });
    }
  }
  return tips;
}

/** A fixture path: ~/… is under the fixture home, a relative one is in the session's folder. */
const fixturePath = (path, { cwd, home }) => (path.startsWith('~/') ? join(home, path.slice(2)) : join(cwd, path));

/** The `n`th tool call of turn `i`; ids are unique, as Claude's are, so each result finds its call. */
function toolCall(tool, i, n, where) {
  const input = tool.input?.file_path ? { ...tool.input, file_path: fixturePath(tool.input.file_path, where) } : { ...tool.input };
  return { type: 'tool_use', id: tool.id ?? `toolu_${i}_${n}_${tool.name}`, name: tool.name, input };
}

// Stand-in text of about `chars` characters, for what a file or a tool result put into context.
const filler = (chars) => 'Lorem ipsum dolor sit amet. '.repeat(Math.ceil(chars / 28)).slice(0, chars);

/**
 * The transcript entries for a turn: a prompt, a reply with its tool calls
 * (and their results when a tool has `result`, its size in characters), a
 * compaction (and its summary), or files loaded into context
 * (memory: [{ path, type, chars }]). A reply's `context` is the input size
 * Claude reports for that call.
 */
function turnEntries(turn, i, where, common) {
  if (turn.prompt) return [{ type: 'user', ...common, message: { role: 'user', content: turn.prompt } }];
  if (turn.compact) {
    return [
      { type: 'system', subtype: 'compact_boundary', ...common, content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: turn.compact } },
      ...(turn.summary ? [{ type: 'user', ...common, uuid: randomUUID(), isCompactSummary: true, message: { role: 'user', content: filler(turn.summary) } }] : []),
    ];
  }
  if (turn.memory) {
    const files = turn.memory.map((m) => ({ path: fixturePath(m.path, where), type: m.type, content: filler(m.chars ?? 0) }));
    return [{ type: 'attachment', ...common, attachment: { type: 'instructions', files } }];
  }
  const tools = [...(turn.tool ? [turn.tool] : []), ...(turn.tools ?? [])];
  const calls = tools.map((tool, n) => toolCall(tool, i, n, where));
  const usage = turn.context ? { usage: { input_tokens: 3, cache_read_input_tokens: turn.context - 3, cache_creation_input_tokens: 0, output_tokens: 400 } } : {};
  const reply = { type: 'assistant', ...common, message: { role: 'assistant', content: [...(turn.reply ? [{ type: 'text', text: turn.reply }] : []), ...calls], ...usage } };
  const results = tools.map((tool, n) => (tool.result ? { type: 'tool_result', tool_use_id: calls[n].id, content: filler(tool.result) } : null)).filter(Boolean);
  return results.length > 0 ? [reply, { type: 'user', ...common, uuid: randomUUID(), message: { role: 'user', content: results } }] : [reply];
}

/** Transcript lines for a session's turns, the last one `minutesAgo` before now. */
function transcriptLines(session, { sessionId, cwd, branch, now, home }) {
  const at = (i) => new Date(now - minutes(session.minutesAgo) - (session.turns.length - 1 - i) * 30_000).toISOString();
  const lines = session.turns.flatMap((turn, i) => turnEntries(turn, i, { cwd, home }, { sessionId, cwd, gitBranch: branch, timestamp: at(i), uuid: randomUUID() }));
  return [{ type: 'ai-title', sessionId, aiTitle: session.title }, ...lines];
}

/** A session's subagents: each one's transcript and .meta.json, under <session>/subagents as Claude Code keeps them. */
function writeSubagents(session, { dir, sessionId, cwd, branch, now, home }) {
  for (const [n, agent] of (session.subagents ?? []).entries()) {
    const subagents = join(dir, sessionId, 'subagents');
    mkdirSync(subagents, { recursive: true });
    const agentId = `a${n}fixture`;
    writeFileSync(join(subagents, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: agent.agentType, description: agent.description, toolUseId: agent.toolUseId }));
    const lines = [{ prompt: agent.description }, ...agent.turns]
      .flatMap((turn, i) => turnEntries(turn, i, { cwd, home }, { sessionId, agentId, cwd, gitBranch: branch, timestamp: new Date(now).toISOString(), uuid: randomUUID() }))
      .map((entry) => ({ ...entry, isSidechain: true }));
    writeFileSync(join(subagents, `agent-${agentId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  }
}

function folderOf(code, worktree) {
  const repo = REPOS.find((r) => worktree === r.name || worktree.startsWith(`${r.name}-`));
  const wt = repo.worktrees.find((w) => worktree === `${repo.name}-${w.suffix}`);
  return { cwd: join(code, worktree), branch: wt?.branch ?? 'main' };
}

/**
 * A stand-in for a session that runs in a window of the fixtures' own tmux
 * server, showing `screen`. Its pid is the pane's, so switchyard finds the
 * session's pane by its tty, as it does a real one's. Returns the pid.
 */
function startInTmux({ env, root, name, cwd, screen }) {
  const file = join(root, `${name}.screen`);
  writeFileSync(file, screen.join('\n'));
  const command = `cat '${file}'; exec sleep 86400`;
  const tmux = (args) => execFileSync('tmux', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const format = ['-P', '-F', '#{pane_pid}'];
  let started;
  try {
    started = tmux(['new-window', '-d', '-t', `=${TMUX_SESSION}:`, '-n', name, '-c', cwd, ...format, command]);
  } catch {
    started = tmux(['new-session', '-d', '-s', TMUX_SESSION, '-n', name, '-c', cwd, ...PANE_SIZE, ...format, command]);
  }
  return Number(started);
}

function startDetached() {
  const child = spawn('sleep', ['86400'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

/** Writes transcripts and registry entries; returns running pids and hook payloads. */
function buildSessions({ code, claudeDir, now, env, root }) {
  const pids = [];
  const approvals = [];
  for (const session of SESSIONS) {
    const sessionId = randomUUID();
    const { cwd, branch } = folderOf(code, session.worktree);
    const dir = join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    const file = join(dir, `${sessionId}.jsonl`);
    mkdirSync(dir, { recursive: true });
    const home = dirname(claudeDir);
    writeFileSync(file, `${transcriptLines(session, { sessionId, cwd, branch, now, home }).map((l) => JSON.stringify(l)).join('\n')}\n`);
    writeSubagents(session, { dir, sessionId, cwd, branch, now, home });
    const lastAt = new Date(now - minutes(session.minutesAgo));
    utimesSync(file, lastAt, lastAt);
    if (!session.status) continue;

    const pid = session.screen
      ? startInTmux({ env, root, name: session.worktree, cwd, screen: session.screen })
      : startDetached();
    pids.push(pid);
    writeFileSync(join(claudeDir, 'sessions', `${pid}.json`), JSON.stringify({
      pid, sessionId, cwd, kind: 'interactive', status: session.status, nameSource: 'derived',
      startedAt: now - minutes(session.minutesAgo + 20), statusUpdatedAt: lastAt.getTime(),
    }));
    if (session.approval) {
      const { tool_name, file: path, ...edit } = session.approval;
      approvals.push({
        hook_event_name: 'PermissionRequest', session_id: sessionId, cwd, permission_mode: 'default',
        transcript_path: file, tool_name, tool_input: { file_path: join(cwd, path), ...edit },
      });
    }
  }
  return { pids, approvals };
}

// The PR review agent's report on storefront#39, as its transcript keeps it.
const PR_REVIEW_REPORT = [
  '**Summary:** Caches product images at the edge for an hour and sets `Cache-Control` on image responses. Medium risk: it changes what every shopper is served.',
  '',
  '**Blockers (Must Fix):**',
  '- `src/images/cache.js:24`: the cache key leaves out the image size, so a thumbnail can be served where the full image was asked for.',
  '',
  '**Suggestions (Should Fix):**',
  '- `src/images/cache.js:41`: purging after a product edit isn\'t tested.',
  '',
  '**Verdict:** `Request Changes`: the cache key needs the size.',
].join('\n');

/** A reviewer's report as its transcript keeps it: its one reply, at `at`. */
function writeReport({ claudeDir, path, sessionId, at, text }) {
  const dir = join(claudeDir, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const reply = { type: 'assistant', sessionId, cwd: path, timestamp: new Date(at).toISOString(), uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } };
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${JSON.stringify(reply)}\n`);
}

/** A finished review of storefront#39 by the PR review agent (see src/pr-review.js): its record and its transcript. */
function writePrReview({ home, code, claudeDir, now, headSha }) {
  const sessionId = '5f0c9a7e-2b4d-4e1f-9a3c-6d8e7f9a0b1c';
  const path = join(code, 'storefront-review-39');
  const startedAt = now - 20 * 60_000;
  writeFiles(join(home, '.config', 'switchyard'), {
    'pr-reviews.json': JSON.stringify({ reviews: { 'acme/storefront#39': { repo: 'acme/storefront', number: 39, path, sessionId, startedAt, headSha } } }),
  });
  writeReport({ claudeDir, path, sessionId, at: startedAt + 5 * 60_000, text: PR_REVIEW_REPORT });
}

// A review of a branch no task or PR is about, from the Worktrees page: the code judged on its own merits.
const BRANCH_REVIEW_REPORT = [
  '**Summary:** Removes the holiday banner and its styles. Low risk: nothing else uses them.',
  '',
  '**Blockers (Must Fix):** None.',
  '',
  '**Suggestions (Should Fix):**',
  '- `src/layout/Header.tsx:12`: the empty wrapper the banner sat in is still rendered.',
  '',
  '**Verdict:** `Approve`: a clean removal.',
].join('\n');

/** A finished review of the remove-banner worktree (see src/review.js): its record and its transcript. */
function writeWorktreeReview({ home, code, claudeDir, now, headSha }) {
  const sessionId = '6a1d0b8f-3c5e-4f2a-8b4d-7e9f0a1b2c3d';
  const path = join(code, 'storefront-remove-banner');
  const startedAt = now - 45 * 60_000;
  writeFiles(join(home, '.config', 'switchyard'), {
    'worktree-reviews.json': JSON.stringify({ reviews: { [path]: { path, sessionId, startedAt, headSha, since: null, rewritten: false } } }),
  });
  writeReport({ claudeDir, path, sessionId, at: startedAt + 4 * 60_000, text: BRANCH_REVIEW_REPORT });
}

/** A `gh` on PATH that answers from the fixture PRs. */
function installFakeGh(root, tips, now) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const prs = pullRequests(now).map((pr) => ({ ...pr, headRefOid: tips.get(`${pr.repository.nameWithOwner}#${pr.headRefName}`) ?? '0'.repeat(40) }));
  const fixture = join(root, 'gh-fixture.json');
  writeFileSync(fixture, JSON.stringify({ viewer: VIEWER, prs, issues: ISSUES }));
  const script = join(bin, 'gh');
  writeFileSync(script, `#!/bin/sh\nexec "${process.execPath}" "${join(HERE, 'fake-gh.mjs')}" "$@"\n`);
  chmodSync(script, 0o755);
  return { bin, fixture };
}

/**
 * Lays out the fixture world for a server on `port`: HOME at `home` (default
 * <root>/home), everything else under `root`. The page shows paths under
 * /Users/<name> or /home/<name> as ~/…, so CI passes a home like /home/dev.
 * @returns {{ env: NodeJS.ProcessEnv, approvals: object[], stop: () => void }}
 */
export function buildFixtures({ root: tempRoot, home: homeDir, port, now }) {
  // Real paths, as git reports them (macOS's /var is a link to /private/var), so sessions match worktrees.
  const root = realpathSync(tempRoot);
  const home = homeDir ?? join(root, 'home');
  mkdirSync(home, { recursive: true });
  const code = join(home, 'code');
  const claudeDir = join(home, '.claude');
  mkdirSync(join(claudeDir, 'sessions'), { recursive: true });
  mkdirSync(join(claudeDir, 'plans'), { recursive: true });
  writeFileSync(join(claudeDir, 'plans', PLAN_FILE), PLAN);
  mkdirSync(code, { recursive: true });
  // The approvals hook, as `npm run hook -- install` writes it, so the page offers Review.
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: 'http', url: `http://127.0.0.1:${port}${HOOK_PATH}`, timeout: 3600 }] }] },
  }));

  // Only what git and the server need: none of your global git config, tmux server or gh login.
  // tmux gets a server of its own under root, and UTF-8, or it draws a dialog's ❯ and ─ as _.
  const {
    TMUX: _tmux, TMUX_PANE: _pane, GH_TOKEN: _gh, GITHUB_TOKEN: _github, XDG_CONFIG_HOME: _config, ...inherited
  } = process.env;
  const baseEnv = { ...inherited, HOME: home, GIT_CONFIG_NOSYSTEM: '1', TZ: 'UTC', TMUX_TMPDIR: root, LC_ALL: 'C.UTF-8' };
  const tips = buildRepos(code, makeGit(baseEnv), now);
  const { pids, approvals } = buildSessions({ code, claudeDir, now, env: baseEnv, root });
  const gh = installFakeGh(root, tips, now);
  // ClickUp connected, as the Tasks page leaves it: the token file, and a stand-in ClickUp to answer.
  writeFiles(join(home, '.config', 'switchyard'), {
    'task-tools.json': JSON.stringify({ clickup: { ...CLICKUP, workspaceId: CLICKUP.workspaces[0].id } }),
    'tasks.json': JSON.stringify({ tasks: hubTasks(now) }),
  });
  writePrReview({ home, code, claudeDir, now, headSha: tips.get('acme/storefront#perf/image-cache') ?? '0'.repeat(40) });
  writeWorktreeReview({ home, code, claudeDir, now, headSha: tips.get('acme/storefront#chore/remove-banner') ?? '0'.repeat(40) });
  const clickup = startFakeClickUp({ port: port + 1, now });

  const env = {
    ...baseEnv,
    PATH: `${gh.bin}:${process.env.PATH}`,
    PORT: String(port),
    SWITCHYARD_ROOTS: code,
    SWITCHYARD_FAKE_GH: gh.fixture,
    SWITCHYARD_CLICKUP_API: clickup.url,
    // The fixtures' own config.json (none yet: every setting at its default), never the checkout's.
    SWITCHYARD_CONFIG: join(home, '.config', 'switchyard', 'config.json'),
  };
  const stop = () => {
    clickup.stop();
    // The tmux server takes the sessions in its panes with it.
    try {
      execFileSync('tmux', ['kill-server'], { env: baseEnv, stdio: 'ignore' });
    } catch {
      // Not running.
    }
    pids.forEach((pid) => {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    });
  };
  return { env, approvals, stop };
}
