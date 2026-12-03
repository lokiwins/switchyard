import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ActionError, messageOf } from './errors.js';
import { run } from './exec.js';
import { shellQuoteAlways } from './shell.js';
import { log } from './log.js';

/*
 * Drives the tmux windows switchyard starts: one session, a window (tab) per
 * task. A session is addressed by its exact name (`=name`), a window by its
 * id (`@4`) and a pane by its id (`%3`). Ids are unique on the tmux server
 * and don't change, so typing and keys reach the right pane wherever, or
 * whether, the session is attached.
 *
 * Jump shows a task in a terminal tab of its own: a small "view" session
 * holding only the task's window (linked, not moved), attached in the tab.
 * Closing the tab ends the view and leaves the task running; the task's
 * window closing empties the view, which ends it and closes the tab.
 *
 * A client made with a `socket` runs every command on that server (tmux -S),
 * switchyard's own, kept out of /tmp where cleanup could delete it. Without
 * one it's tmux's default server, where your own tmux sessions run. A pane
 * says which server it's on (`socket`, null for the default), and `at()` is
 * the client for that server.
 */

const PANE_FORMAT = '#{pane_tty}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}';
const NEW_WINDOW_FORMAT = '#{window_id}\t#{pane_id}';
const CLIENT_FORMAT = '#{client_tty}\t#{client_control_mode}\t#{window_id}';
// A view session's name: this, then the number of the window it shows.
const VIEW_PREFIX = 'switchyard-view-';
const WINDOW_ID = /^@(\d+)$/;
const PANE_ID = /^%\d+$/;
const MAX_WINDOW_NAME = 60;
// The PATH a new terminal tab starts from. tmux gives a new window the PATH
// of the tmux command that made it (`-e PATH=` doesn't change that), so that
// command runs with this one: the window's login shell then builds PATH from
// your profile, as a new tab does, instead of inheriting switchyard's, which a
// Node version manager puts its own bin folder (and any old global `claude`
// in it) at the front of.
const LOGIN_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
// Escape stops Claude Code's current turn without exiting it.
const INTERRUPT_KEY = 'Escape';
// The keys that work a dialog: an option's number, → to its next tab, ↑/↓ to select, Tab to amend.
const DIALOG_KEYS = /^([1-9]|Right|Up|Down|Tab)$/;
// Typed text must not contain keys of its own (Return, Esc, Ctrl-…).
const CONTROL_CHARACTERS = /[\0-\x1f\x7f-\x9f\u2028\u2029]/;

export class TmuxError extends ActionError {}

// A socket's path can be at most 104 bytes on macOS, its end included.
const MAX_SOCKET_PATH = 103;

/**
 * switchyard's own tmux socket, in its own folder (~/.config/switchyard/tmux)
 * rather than /tmp, where a socket can be deleted or replaced out from
 * under a running server, stranding every session on it. Null when the path would be
 * too long for a socket: then it's tmux's default.
 */
export function ownSocket(dir) {
  const path = join(dir, 'tmux');
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH ? path : null;
}

export const hasControlCharacters = (text) => CONTROL_CHARACTERS.test(text);

const isView = (session) => session.startsWith(VIEW_PREFIX);

/**
 * Parse `list-panes -a -F PANE_FORMAT` into tty -> { session, window, windowName, pane, socket }, `socket` being the
 * server's (null for the default one). A pane in a view is listed again under the view's name, which is left out:
 * the session it belongs to is its home.
 */
export function parsePanes(text, socket = /** @type {string | null} */ (null)) {
  return new Map(text.split('\n').flatMap((line) => {
    const [tty, session, window, windowName, pane] = line.split('\t');
    return tty && session && window && pane && !isView(session) ? [[tty, { session, window, windowName: windowName ?? '', pane, socket }]] : [];
  }));
}

/** A tmux window name from a label: "." and ":" would read as target separators, the rest just reads better as dashes. */
export function windowNameFor(label) {
  return label.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_WINDOW_NAME);
}

/** The full path of `command` on `path`, or the bare name when it isn't there. */
export function findOnPath(command, path = process.env.PATH ?? '') {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, command), constants.X_OK);
      return join(dir, command);
    } catch {
      // Not in this folder.
    }
  }
  return command;
}

// A user option: tmux's own options can't be set this way.
const USER_OPTION = /^@[A-Za-z0-9_-]+$/;

function parseNewWindow(text) {
  const [window, pane] = text.trim().split('\t');
  return { window, pane };
}

/** Whether tmux failed because it isn't installed or no server is running: nothing to list, not a fault. */
const tmuxAbsent = (error) => error.code === 'ENOENT' || /ENOENT|no server running|error connecting to/.test(error.message);

export function createTmux({ exec = run, locate = () => findOnPath('tmux'), socket = /** @type {string | null} */ (null) } = {}) {
  // The server every command goes to: this client's socket, or tmux's default.
  const on = (args) => (socket ? ['-S', socket, ...args] : args);
  // As typed into a shell, for a terminal tab's command.
  const socketWords = socket ? ` -S ${shellQuoteAlways(socket)}` : '';
  /** @param {string[]} args @param {{ fromNewTab?: boolean, encoding?: BufferEncoding | 'buffer' }} [options] */
  async function tmux(args, { fromNewTab = false, encoding } = {}) {
    try {
      return fromNewTab
        ? await exec(locate(), on(args), { env: { ...process.env, PATH: LOGIN_PATH } })
        : await exec('tmux', on(args), encoding ? { encoding } : undefined);
    } catch (error) {
      if (/ENOENT/.test(messageOf(error))) throw new TmuxError(501, 'tmux is not installed (brew install tmux)');
      throw new TmuxError(502, `tmux: ${messageOf(error)}`);
    }
  }

  const self = {
    /** The client for another server: `null` is tmux's default one. */
    at(other) {
      return other === socket ? self : createTmux({ exec, locate, socket: other });
    },

    /** Whether tmux is installed. */
    async isInstalled() {
      try {
        await exec('tmux', ['-V']);
        return true;
      } catch {
        return false;
      }
    },

    /** Every pane on the server by tty; empty when tmux is missing or not running. */
    async listPanes() {
      try {
        return parsePanes(await exec('tmux', on(['list-panes', '-a', '-F', PANE_FORMAT])), socket);
      } catch (error) {
        if (!tmuxAbsent(error)) log.warn('listing tmux panes', error);
        return new Map();
      }
    },

    /** Every pane on this server, and on the default one, where your own tmux sessions run. */
    async listAllPanes() {
      if (!socket) return self.listPanes();
      const [own, yours] = await Promise.all([self.listPanes(), self.at(null).listPanes()]);
      return new Map([...own, ...yours]);
    },

    /** Whether `session` has a window called `name`; false when the session doesn't exist. */
    async hasWindow(session, name) {
      try {
        const names = await exec('tmux', on(['list-windows', '-t', `=${session}`, '-F', '#{window_name}']));
        return names.split('\n').includes(name);
      } catch {
        return false;
      }
    },

    /**
     * Open a window running your shell in `cwd`, in `session`, starting the
     * session (detached) if it isn't running. The window opens in the
     * background, so whoever is attached stays where they are. `env` is set
     * in the window's environment. Resolves to { window, pane } ids.
     * @param {{ session: string, name: string, cwd: string, env?: Record<string, string> }} options
     */
    async newWindow({ session, name, cwd, env = {} }) {
      const variables = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
      const window = [...variables, '-n', name, '-c', cwd, '-P', '-F', NEW_WINDOW_FORMAT];
      const open = async (args) => parseNewWindow(await tmux(args, { fromNewTab: true }));
      const inSession = ['new-window', '-d', '-t', `=${session}:`, ...window];
      const newSession = ['new-session', '-d', '-s', session, ...window];
      try {
        return await open(inSession);
      } catch (error) {
        if (!(error instanceof ActionError) || error.status !== 502) throw error;
      }
      try {
        return await open(newSession);
      } catch (error) {
        // Another task started the session in between: add the window to it.
        if (!/duplicate session/.test(messageOf(error))) throw error;
        return await open(inSession);
      }
    },

    /** Type one line into a pane and press Enter. */
    async sendLine(pane, text) {
      if (hasControlCharacters(text)) throw new TmuxError(400, 'Refusing to type control characters');
      await tmux(['send-keys', '-t', pane, '-l', '--', text]);
      await tmux(['send-keys', '-t', pane, 'Enter']);
    },

    /** Press a key that works a dialog on a pane's screen: an option's number, Right, Up, Down or Tab. */
    async pressKey(pane, key) {
      if (!DIALOG_KEYS.test(key)) throw new TmuxError(400, 'Only an option number, arrows or Tab can be pressed');
      await tmux(['send-keys', '-t', pane, key]);
    },

    /** Press Enter in a pane: confirms the choice a dialog has highlighted. */
    async confirm(pane) {
      await tmux(['send-keys', '-t', pane, 'Enter']);
    },

    /** The program a pane runs in front (its shell when nothing else is), or null when the pane is gone. */
    async paneCommand(pane) {
      try {
        return (await exec('tmux', on(['display-message', '-p', '-t', pane, '#{pane_current_command}']))).trim();
      } catch {
        return null;
      }
    },

    async interrupt(pane) {
      await tmux(['send-keys', '-t', pane, INTERRUPT_KEY]);
    },

    /** A pane's window, size and cursor position. */
    async paneSize(pane) {
      const [window, ...numbers] = (await tmux(['display-message', '-p', '-t', pane, '#{window_id} #{pane_width} #{pane_height} #{cursor_x} #{cursor_y}']))
        .trim().split(' ');
      const [cols, rows, cursorX, cursorY] = numbers.map(Number);
      return { window, cols, rows, cursorX, cursorY };
    },

    /** The size of a session's current window (the one its clients are showing). */
    async currentWindowSize(session) {
      const [cols, rows] = (await tmux(['display-message', '-p', '-t', `=${session}:`, '#{window_width} #{window_height}']))
        .trim().split(' ').map(Number);
      return { cols, rows };
    },

    /**
     * What a pane shows right now, as text with its colours (a dialog's active
     * tab is shown only by colour). `joined`: lines the pane wrapped come back
     * as the one line they were written as.
     */
    async screenText(pane, { joined = false } = {}) {
      return tmux(['capture-pane', '-p', '-e', ...(joined ? ['-J'] : []), '-t', pane]);
    },

    /** What a pane shows, with colours, plus up to `history` lines of scrollback, as raw bytes. */
    async capturePane(pane, history) {
      return tmux(['capture-pane', '-p', '-e', '-t', pane, '-S', `-${history}`], { encoding: 'buffer' });
    },

    /** The terminals (ttys) showing a window right now; switchyard's own control-mode clients aren't terminals. */
    async clientsShowing(window) {
      return (await tmux(['list-clients', '-F', CLIENT_FORMAT])).split('\n').flatMap((line) => {
        const [tty, controlMode, shown] = line.split('\t');
        return tty && controlMode === '0' && shown === window ? [tty] : [];
      });
    },

    /**
     * The terminals showing `session` through iTerm's tmux integration
     * (`tmux -CC`): control-mode clients with a tty. switchyard's own control
     * clients (the live terminal) have none. Empty when the session isn't there.
     */
    async integrationClients(session) {
      try {
        const lines = await exec('tmux', on(['list-clients', '-t', `=${session}`, '-F', '#{client_tty}\t#{client_control_mode}']));
        return lines.split('\n').flatMap((line) => {
          const [tty, controlMode] = line.split('\t');
          return tty && controlMode === '1' ? [tty] : [];
        });
      } catch (error) {
        if (!tmuxAbsent(error) && !/can't find session/.test(messageOf(error))) log.warn('listing tmux clients', error);
        return [];
      }
    },

    /** Whether `session` is running. */
    async hasSession(session) {
      try {
        await exec('tmux', on(['has-session', '-t', `=${session}`]));
        return true;
      } catch {
        return false;
      }
    },

    /** The pane `session` is showing now, e.g. "%7". */
    async activePane(session) {
      return (await tmux(['display-message', '-p', '-t', `=${session}:`, '#{pane_id}'])).trim();
    },

    /**
     * The shell command that shows all of `session` in iTerm through its tmux
     * integration, each window a window or tab of iTerm's own. It names this
     * server's socket: the new tab's shell might otherwise find another server.
     */
    async integrationCommand(session) {
      const socket = (await tmux(['display-message', '-p', '#{socket_path}'])).trim();
      return `exec tmux -S ${shellQuoteAlways(socket)} -CC attach-session -t ${shellQuoteAlways(`=${session}`)}`;
    },

    /**
     * A view of one window, for a terminal tab: made if it isn't there, and
     * the shell command that attaches it. Attached, the view ends when its
     * tab closes (destroy-unattached), and the tab is titled after the window.
     */
    async openView(window) {
      const number = WINDOW_ID.exec(window)?.[1];
      if (!number) throw new TmuxError(400, 'Expected a tmux window id like @4');
      const name = `${VIEW_PREFIX}${number}`;
      const target = `=${name}`;
      try {
        await exec('tmux', on(['has-session', '-t', target]));
      } catch {
        const [first] = (await tmux(['new-session', '-d', '-s', name, '-P', '-F', '#{window_id}'])).trim().split('\n');
        await tmux(['link-window', '-s', window, '-t', `${target}:`, ';', 'kill-window', '-t', first]);
      }
      // set-option takes a pane target, which "=name" alone isn't; "=name:" is the session's current window.
      const session = shellQuoteAlways(`${target}:`);
      return [
        `exec tmux${socketWords} attach-session -t ${shellQuoteAlways(target)}`,
        `set-option -t ${session} destroy-unattached on`,
        `set-option -t ${session} set-titles on`,
        `set-option -t ${session} set-titles-string '#W'`,
      ].join(" ';' ");
    },

    /** Close a window; closing a session's last window ends the session. */
    async killWindow(window) {
      await tmux(['kill-window', '-t', window]);
    },

    /** Tag a window with a user option (@name), which tmux keeps for as long as the window. */
    async setWindowOption(window, name, value) {
      if (!WINDOW_ID.test(window)) throw new TmuxError(400, 'Expected a tmux window id like @4');
      if (!USER_OPTION.test(name)) throw new TmuxError(400, 'Expected a user option like @name');
      await tmux(['set-option', '-w', '-t', window, name, value]);
    },

    /**
     * The panes of `session` whose window has the user option `name` set: { window, name, pane, command, value },
     * `command` being what the pane runs in front. Empty when the session or server isn't there.
     */
    async taggedPanes(session, name) {
      if (!USER_OPTION.test(name)) throw new TmuxError(400, 'Expected a user option like @name');
      let text;
      try {
        text = await exec('tmux', on(['list-panes', '-s', '-t', `=${session}`, '-F', `#{window_id}\t#{window_name}\t#{pane_id}\t#{pane_current_command}\t#{${name}}`]));
      } catch (error) {
        if (!tmuxAbsent(error) && !/can't find session/.test(messageOf(error))) log.warn('listing tagged tmux panes', error);
        return [];
      }
      return text.split('\n').flatMap((line) => {
        const [window, windowName, pane, command, value] = line.split('\t');
        return value ? [{ window, name: windowName, pane, command, value }] : [];
      });
    },

    /** Close one pane, and what runs in it; its window stays for its other panes. */
    async killPane(pane) {
      if (!PANE_ID.test(pane)) throw new TmuxError(400, 'Expected a tmux pane id like %3');
      await tmux(['kill-pane', '-t', pane]);
    },
  };
  return self;
}
