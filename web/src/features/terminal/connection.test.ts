import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEventSource } from '../../test-support/fakes';
import { NEW_LINE } from './keys';

/*
 * The live terminal's client, driven through startLiveTerminal with xterm.js,
 * the stream, the pane's size and the server stood in for: what's typed, what's
 * drawn and reported back, sizes, and the stream ending or dropping.
 */

const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static all: FakeTerminal[] = [];
    options: Record<string, unknown> = {};
    drawn: string[] = [];
    sizes: Array<[number, number]> = [];
    element: HTMLElement | null = null;
    disposed = false;
    typed: ((data: string) => void) | null = null;
    keys: ((event: KeyboardEvent) => boolean) | null = null;
    constructor(options: Record<string, unknown>) {
      Object.assign(this.options, options);
      FakeTerminal.all.push(this);
    }
    loadAddon() {}
    open(element: HTMLElement) { this.element = element; }
    write(data: string | Uint8Array, done?: () => void) {
      if (typeof data !== 'string') this.drawn.push(new TextDecoder().decode(data));
      done?.();
    }
    resize(cols: number, rows: number) { this.sizes.push([cols, rows]); }
    reset() { this.drawn = []; }
    focus() {}
    onData(handler: (data: string) => void) {
      this.typed = handler;
      return { dispose: () => { this.typed = null; } };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { this.keys = handler; }
    dispose() { this.disposed = true; }
  }
  class FakeFit {
    static size: { cols: number; rows: number } | undefined = { cols: 100, rows: 30 };
    proposeDimensions() { return FakeFit.size; }
  }
  class FakeWebgl {
    static unavailable = false;
    constructor() { if (FakeWebgl.unavailable) throw new Error('no WebGL'); }
    onContextLoss() {}
    dispose() {}
  }
  return { FakeTerminal, FakeFit, FakeWebgl };
});

vi.mock('./xterm', () => ({ Terminal: xterm.FakeTerminal, FitAddon: xterm.FakeFit, WebglAddon: xterm.FakeWebgl }));

/** The pane's size watcher, fired by hand. */
class FakeResizeObserver {
  static last: FakeResizeObserver | null = null;
  disconnected = false;
  readonly changed: () => void;
  constructor(changed: () => void) {
    this.changed = changed;
    FakeResizeObserver.last = this;
  }
  observe() {}
  disconnect() { this.disconnected = true; }
}

interface Post { url: string; body: Record<string, unknown> }
let posts: Post[] = [];
let inFlight = 0;
let mostInFlight = 0;
// Each POST's answer waits for `answerPosts()` when holding, so the tests can type while one is out.
let holding = false;
let waiting: Array<() => void> = [];
const answerPosts = async () => {
  holding = false;
  while (waiting.length) {
    waiting.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  xterm.FakeTerminal.all = [];
  xterm.FakeFit.size = { cols: 100, rows: 30 };
  xterm.FakeWebgl.unavailable = false;
  FakeEventSource.last = null;
  posts = [];
  inFlight = 0;
  mostInFlight = 0;
  holding = false;
  waiting = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    if (holding) await new Promise<void>((resolve) => waiting.push(resolve));
    inFlight -= 1;
    return new Response(JSON.stringify({ success: true, data: {} }), { headers: { 'Content-Type': 'application/json' } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function fakeView() {
  const view = {
    status: [] as string[],
    live: [] as boolean[],
    canReconnect: [] as boolean[],
    failures: [] as string[],
    setStatus: (text: string) => { view.status.push(text); },
    setLive: (live: boolean) => { view.live.push(live); },
    setCanReconnect: (can: boolean) => { view.canReconnect.push(can); },
    failed: (message: string) => { view.failures.push(message); },
  };
  return view;
}

const stream = () => FakeEventSource.last as FakeEventSource;
const posted = (path: string) => posts.filter((p) => p.url === path).map((p) => p.body);
const base64 = (text: string) => btoa(text);

/** Open a terminal for `sessionId` and wait until it has connected (or given up). */
async function open(sessionId = 's1') {
  const { startLiveTerminal } = await import('./connection');
  const slot = document.createElement('div');
  document.body.append(slot);
  const view = fakeView();
  const live = startLiveTerminal(sessionId, slot, view);
  await vi.waitFor(() => expect(view.status.length).toBeGreaterThan(0));
  return { live, view, slot, terminal: xterm.FakeTerminal.all.at(-1)! };
}

/** Open and have the server say it's ready: token t1 at 100×30. */
async function openReady(sessionId = 's1') {
  const opened = await open(sessionId);
  stream().send('ready', JSON.stringify({ token: 't1', cols: 100, rows: 30 }));
  return opened;
}

describe('connecting', () => {
  it("asks for the session at the size the pane has room for, then shows it live at the server's size", async () => {
    const { view, terminal } = await openReady('a b');
    expect(stream().url).toBe('/api/terminal/live?sessionId=a%20b&cols=100&rows=30');
    expect(view.status).toEqual(['Connecting…', '100×30']);
    expect(view.live).toEqual([true]);
    expect(terminal.sizes.at(-1)).toEqual([100, 30]);
  });

  it("without WebGL it says so and doesn't connect", async () => {
    xterm.FakeWebgl.unavailable = true;
    const { view } = await open();
    expect(view.status).toEqual(["Can't draw: WebGL is unavailable"]);
    expect(FakeEventSource.last).toBeNull();
  });

  it('a ready event without a token is ignored', async () => {
    const { view } = await open();
    stream().send('ready', JSON.stringify({ cols: 100, rows: 30 }));
    expect(view.live).toEqual([]);
  });
});

describe('output', () => {
  it('is drawn, and how much was drawn is reported in one batch, not per chunk', async () => {
    const { terminal } = await openReady();
    stream().send('output', base64('hello '));
    stream().send('output', base64('world'));
    expect(terminal.drawn).toEqual(['hello ', 'world']);
    expect(posted('/api/terminal/ack')).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(posted('/api/terminal/ack')).toEqual([{ token: 't1', bytes: 11 }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posted('/api/terminal/ack')).toHaveLength(1);
  });
});

describe('typing', () => {
  it('goes in order, one request at a time, with what was typed meanwhile in the next', async () => {
    const { terminal } = await openReady();
    holding = true;
    terminal.typed?.('l');
    terminal.typed?.('s');
    terminal.typed?.('\r');
    expect(posted('/api/terminal/input')).toEqual([{ token: 't1', data: 'l' }]);
    await answerPosts();
    expect(posted('/api/terminal/input')).toEqual([{ token: 't1', data: 'l' }, { token: 't1', data: 's\r' }]);
    expect(mostInFlight).toBe(1);
  });

  it('a long paste is sent in pieces small enough for the server', async () => {
    const { terminal } = await openReady();
    terminal.typed?.('x'.repeat(1500));
    await vi.advanceTimersByTimeAsync(0);
    const sent = posted('/api/terminal/input').map((b) => String(b.data));
    expect(sent.map((d) => d.length)).toEqual([600, 600, 300]);
    expect(mostInFlight).toBe(1);
  });

  it('is dropped while not connected, rather than typed in later', async () => {
    const { terminal } = await open();
    terminal.typed?.('rm -rf build\r');
    await vi.advanceTimersByTimeAsync(0);
    expect(posted('/api/terminal/input')).toEqual([]);
  });

  it('Shift+Enter is sent as a new line, not as Enter (which would submit the prompt)', async () => {
    const { terminal } = await openReady();
    const handledByXterm = terminal.keys?.(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
    expect(handledByXterm).toBe(false);
    expect(terminal.keys?.(new KeyboardEvent('keydown', { key: 'a' }))).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(posted('/api/terminal/input')).toEqual([{ token: 't1', data: NEW_LINE }]);
  });
});

describe('resizing', () => {
  it('asks for the new size once the pane has settled, and only when it changed', async () => {
    await openReady();
    await vi.advanceTimersByTimeAsync(200);
    expect(posted('/api/terminal/resize')).toEqual([{ token: 't1', cols: 100, rows: 30 }]);
    xterm.FakeFit.size = { cols: 120, rows: 40 };
    FakeResizeObserver.last?.changed();
    FakeResizeObserver.last?.changed();
    await vi.advanceTimersByTimeAsync(119);
    expect(posted('/api/terminal/resize')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted('/api/terminal/resize').at(-1)).toEqual({ token: 't1', cols: 120, rows: 40 });
    FakeResizeObserver.last?.changed();
    await vi.advanceTimersByTimeAsync(200);
    expect(posted('/api/terminal/resize')).toHaveLength(2);
  });

  it("output drawn for the new size before it arrives is dropped, and the new size goes with the screen's fresh copy", async () => {
    const { terminal } = await openReady();
    await vi.advanceTimersByTimeAsync(200);
    xterm.FakeFit.size = { cols: 120, rows: 40 };
    FakeResizeObserver.last?.changed();
    await vi.advanceTimersByTimeAsync(120);
    stream().send('output', base64('squashed'));
    expect(terminal.drawn).toEqual([]);
    stream().send('resize', JSON.stringify({ cols: 120, rows: 40 }));
    expect(terminal.sizes.at(-1)).toEqual([100, 30]);
    stream().send('output', base64('fresh screen'));
    expect(terminal.sizes.at(-1)).toEqual([120, 40]);
    expect(terminal.drawn).toEqual(['fresh screen']);
    await vi.advanceTimersByTimeAsync(200);
    expect(posted('/api/terminal/ack')).toEqual([{ token: 't1', bytes: 'squashed'.length + 'fresh screen'.length }]);
  });

  it("when tmux keeps another size, what was held back is drawn after all", async () => {
    const { terminal } = await openReady();
    await vi.advanceTimersByTimeAsync(200);
    xterm.FakeFit.size = { cols: 120, rows: 40 };
    FakeResizeObserver.last?.changed();
    await vi.advanceTimersByTimeAsync(120);
    stream().send('output', base64('kept'));
    expect(terminal.drawn).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(terminal.drawn).toEqual(['kept']);
  });
});

describe('the stream ending', () => {
  it('a session that ended says so, and offers no reconnect', async () => {
    const { view } = await openReady();
    stream().send('end', '{}');
    expect(stream().readyState).toBe(FakeEventSource.CLOSED);
    expect(view.status.at(-1)).toBe('Session ended');
    expect(view.live.at(-1)).toBe(false);
    expect(view.canReconnect.at(-1)).toBe(false);
  });

  it('a dropped stream the browser is retrying says so; one it gave up on offers Reconnect, which starts afresh', async () => {
    const { view, live, terminal } = await openReady();
    stream().onerror?.();
    expect(view.status.at(-1)).toBe('Reconnecting…');
    const first = stream();
    first.readyState = FakeEventSource.CLOSED;
    first.onerror?.();
    expect(view.status.at(-1)).toBe('Disconnected');
    expect(view.canReconnect.at(-1)).toBe(true);
    terminal.typed?.('x');
    await vi.advanceTimersByTimeAsync(0);
    // Nothing is typed while disconnected.
    expect(posted('/api/terminal/input')).toEqual([]);
    live.reconnect();
    expect(stream()).not.toBe(first);
    expect(view.status.at(-1)).toBe('Connecting…');
  });
});

describe('closing', () => {
  it('stops the stream and the size watcher, and parks the terminal for the next pane, which reuses it', async () => {
    const { live, slot, terminal } = await openReady();
    const watcher = FakeResizeObserver.last;
    live.close();
    expect(stream().readyState).toBe(FakeEventSource.CLOSED);
    expect(watcher?.disconnected).toBe(true);
    expect(slot.childElementCount).toBe(0);
    expect(document.getElementById('term-parking')?.contains(terminal.element)).toBe(true);
    expect(terminal.typed).toBeNull();
    await open('s2');
    expect(xterm.FakeTerminal.all).toHaveLength(1);
  });

  it('a second pane while the first is open gets a terminal of its own, thrown away when it closes', async () => {
    await openReady('s1');
    const second = await open('s2');
    expect(xterm.FakeTerminal.all).toHaveLength(2);
    second.live.close();
    expect(second.terminal.disposed).toBe(true);
  });

  it('closed before the terminal was ready, it never connects', async () => {
    const { startLiveTerminal } = await import('./connection');
    const view = fakeView();
    const live = startLiveTerminal('s1', document.body, view);
    live.close();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeEventSource.last).toBeNull();
    expect(view.status).toEqual([]);
  });
});
