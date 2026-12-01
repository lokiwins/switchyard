import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEventStream } from './stream';

/** Just enough of EventSource: listeners by event name, and a way to send one. */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static last: FakeEventSource | null = null;
  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: MessageEvent<string>) => void>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  addEventListener(name: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(name, listener);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  send(name: string, data: string) {
    this.listeners.get(name)?.(new MessageEvent(name, { data }));
  }
}

const source = () => FakeEventSource.last as FakeEventSource;

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeEventSource.last = null;
});

describe('useEventStream', () => {
  it('hands each event its parsed data', () => {
    const prs = vi.fn();
    renderHook(() => useEventStream('/api/prs/stream', { prs }));
    act(() => source().send('prs', '{"authored":[]}'));
    expect(prs).toHaveBeenCalledWith({ authored: [] });
  });

  it('a message that is not JSON is logged by name and reported as missed, and the stream carries on', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prs = vi.fn();
    const onMissed = vi.fn();
    renderHook(() => useEventStream('/api/prs/stream', { prs }, { onMissed }));

    act(() => source().send('prs', '{"authored": ['));
    expect(prs).not.toHaveBeenCalled();
    expect(onMissed).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"prs"'), expect.any(SyntaxError));

    act(() => source().send('prs', '{"authored":[]}'));
    expect(prs).toHaveBeenCalledWith({ authored: [] });
  });

  it('a handler that throws is also reported as missed, not lost', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onMissed = vi.fn();
    renderHook(() => useEventStream('/api/agents/stream', { agents: () => { throw new Error('bad shape'); } }, { onMissed }));
    act(() => source().send('agents', '{}'));
    expect(onMissed).toHaveBeenCalledTimes(1);
  });
});
