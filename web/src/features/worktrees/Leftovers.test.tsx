import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveSession } from '../../lib/types';
import { Leftovers } from './Leftovers';
import type { LeftoverFolder } from './types';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const FOLDER: LeftoverFolder = { path: '/code/shop-old', repo: 'shop', mainPath: '/code/shop', reason: 'no-git', modifiedAt: Date.now() };
const SESSION = { sessionId: 's1', pid: 1, cwd: '/code/shop-gone', name: 'Fix the login', status: 'idle', statusUpdatedAt: Date.now(), folderGone: true } as LiveSession;

function show(folders: LeftoverFolder[], sessions: LiveSession[]) {
  return render(<QueryClientProvider client={new QueryClient()}><Leftovers folders={folders} sessions={sessions} /></QueryClientProvider>);
}

describe('Leftovers', () => {
  it('is hidden when nothing is left over', () => {
    const { container } = show([], []);
    expect(container.querySelector('section')?.hidden).toBe(true);
  });

  it('lists a session whose folder is gone, with End, and a leftover folder, with Move to Trash', () => {
    show([FOLDER], [SESSION]);
    expect(screen.getByText('folder deleted')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'End ▾' })).toBeTruthy();
    expect(screen.getByText('not a worktree')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Move to Trash ▾' })).toBeTruthy();
  });

  it('moves a folder to the Trash only from inside its menu, naming the folder', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { removed: FOLDER.path, trashedAs: '/t' } }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    show([FOLDER], []);
    fireEvent.click(screen.getByRole('button', { name: 'Move to Trash ▾' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/worktrees/leftovers/trash');
    expect(JSON.parse(String(init.body))).toEqual({ path: FOLDER.path });
  });
});
