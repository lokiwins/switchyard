import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Capabilities } from '../lib/types';
import { useToastStore } from '../stores/toast';
import { OpenMenu } from './OpenMenu';

/* Open ▾ on a worktree: where each choice opens, and what it says once it has. */

const TMUX = { terminal: 'iTerm', tmux: true } as Capabilities;
const NO_TMUX = { terminal: 'iTerm', tmux: false } as Capabilities;

let opened: Array<Record<string, unknown>> = [];
let answer: Record<string, unknown> = {};

beforeEach(() => {
  opened = [];
  answer = {};
  useToastStore.setState({ toast: null });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    opened.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true, data: { opened: true, ...answer } }));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const menu = (caps: Capabilities) => {
  render(<OpenMenu path="/code/shop-fix" sessions={[]} caps={caps} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open ▾' }));
};
const toastShown = () => useToastStore.getState().toast?.message;

describe('Open ▾', () => {
  it('with tmux, says its choices open in the switchyard tmux session', () => {
    menu(TMUX);
    expect(screen.getByRole('button', { name: 'Open ▾' }).getAttribute('title')).toBe('Open this folder in a new tab of the switchyard tmux session');
    expect(screen.getByRole('button', { name: 'Shell' }).getAttribute('title')).toBe('A shell in this folder, in a new tab of the switchyard tmux session');
    expect(screen.getByRole('button', { name: 'New Claude session' }).getAttribute('title')).toBe('Start claude in this folder, in a new tab of the switchyard tmux session');
  });

  it('without tmux, in a new tab of the terminal app', () => {
    menu(NO_TMUX);
    expect(screen.getByRole('button', { name: 'Shell' }).getAttribute('title')).toBe('A shell in this folder, in a new iTerm tab');
  });

  it('a new session opened in tmux says which window, not that something was resumed', async () => {
    answer = { host: 'tmux', window: 'switchyard:shop-fix' };
    menu(TMUX);
    fireEvent.click(screen.getByRole('button', { name: 'New Claude session' }));
    await waitFor(() => expect(toastShown()).toBe('Opened in tmux window switchyard:shop-fix'));
    expect(opened).toEqual([{ path: '/code/shop-fix', launch: 'claude' }]);
  });

  it('a resumed session says it is resuming', async () => {
    answer = { host: 'tmux', window: 'switchyard:shop-fix' };
    render(<OpenMenu path="/code/shop-fix" sessions={[{ sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', resumeCommand: 'claude --resume x', transcript: { title: 'Fix login' } as never }]} caps={TMUX} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open ▾' }));
    fireEvent.click(screen.getByRole('button', { name: /Fix login/ }));
    await waitFor(() => expect(toastShown()).toBe('Resuming in tmux window switchyard:shop-fix'));
  });
});
