import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEventSource } from '../test-support/fakes';
import { useEventStream } from './stream';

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
