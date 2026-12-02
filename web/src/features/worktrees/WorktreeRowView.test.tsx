import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cssSource } from '../../styles/source';
import type { Capabilities } from '../../lib/types';
import type { RepoGroup, WorktreeRow } from './types';
import { WorktreeRowView } from './WorktreeRowView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = cssSource('base');

const classes = (el: Element | null) => (el?.getAttribute('class') ?? '').split(/\s+/);

const REPO = { name: 'storefront', mainPath: '/code/storefront', worktrees: [] } as unknown as RepoGroup;
const ROW = {
  path: '/code/storefront-fix', branch: 'a-very-long-branch-name-that-will-not-fit', isMain: false, flags: [], needsAttention: true,
  status: { changed: 2, untracked: 1, conflicted: 0, ahead: 3, behind: 0, upstream: 'origin/x' },
  agents: { live: [], last: null, recent: [] }, lastActivityAt: null,
} as unknown as WorktreeRow;

function row(w: WorktreeRow = ROW) {
  return render(<table><tbody><WorktreeRowView repo={REPO} w={w} caps={{}} /></tbody></table>);
}

describe('WorktreeRowView', () => {
  it('marks a row that needs you with a red edge on its first cell', () => {
    row();
    expect(classes(screen.getByRole('row'))).toContain('[&>td:first-child]:shadow-[inset_3px_0_0_var(--red)]');
  });

  it('cuts a long branch name short instead of widening its column', () => {
    row();
    expect(classes(screen.getByTitle(ROW.branch!))).toContain('truncate');
  });

  it('counts commits ahead in green, and keeps the buttons on one line', () => {
    row();
    expect(classes(screen.getByTitle('Commits ahead of upstream'))).toContain('text-green');
    expect(classes(screen.getAllByRole('cell').at(-1)!.firstElementChild)).toContain('flex-nowrap');
  });
});

describe('Review on a worktree', () => {
  const TMUX: Capabilities = { tmux: true };
  const reviewable = (w: Partial<WorktreeRow> = {}, caps: Capabilities = TMUX) => render(
    <QueryClientProvider client={new QueryClient()}>
      <table><tbody><WorktreeRowView repo={REPO} w={{ ...ROW, ...w } as WorktreeRow} caps={caps} /></tbody></table>
    </QueryClientProvider>,
  );

  it('offers Review on a branch that no task is about, and starts a reviewer there', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { sessionId: 's', window: 'w', since: null, rewritten: false } }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetch);
    reviewable();
    const button = screen.getByRole('button', { name: 'Review' });
    expect(button.getAttribute('title')).toMatch(/on its own merits/);
    fireEvent.click(button);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/worktrees/review');
    expect(JSON.parse(String(init.body))).toEqual({ path: ROW.path });
  });

  it("isn't offered on a task's work, the main checkout, a detached or missing worktree, or without tmux", () => {
    const cases: [Partial<WorktreeRow>, Capabilities][] = [
      [{ hubTask: { id: 'sy-1', title: 'Fix' } }, TMUX],
      [{ isMain: true }, TMUX],
      [{ branch: null, detached: true, head: 'abc1234' }, TMUX],
      [{ prunable: true }, TMUX],
      [{}, {}],
    ];
    for (const [w, caps] of cases) {
      reviewable(w, caps);
      expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
      cleanup();
    }
  });

  it('shows its review in the Agents cell, Review again in its panel', () => {
    reviewable({ review: { state: 'approve', sessionId: 'r', startedAt: Date.now(), summary: '**Verdict:** Approve', session: null } });
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    fireEvent.click(screen.getByText('Review: approve'));
    expect(screen.getByRole('button', { name: 'Review again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Read the report' })).toBeTruthy();
  });
});

describe('styles', () => {
  it('tables are styled as elements in base.css, which the Markdown in panes builds on', () => {
    expect(base).toMatch(/\btable\s*{[^}]*table-layout:\s*fixed/);
    expect(base).toMatch(/\bth\s*{[^}]*text-transform:\s*uppercase/);
    expect(base).toMatch(/max-width:\s*900px\)\s*{\s*table\s*{\s*table-layout:\s*auto/);
  });

});
