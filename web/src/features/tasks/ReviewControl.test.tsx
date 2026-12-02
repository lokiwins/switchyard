import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePaneStore } from '../../stores/panes';
import { ReviewControl } from './ReviewControl';
import type { Review } from './types';

/* A task worktree's review: its report in the pane, what it covered, and Review new commits once there are some. */

afterEach(() => {
  cleanup();
  usePaneStore.getState().close();
});

const REPORT = '**Summary:** fine.\n\n**Verdict:** `Request Changes`: tax is skipped.';
const review = (over: Partial<Review> = {}): Review => ({
  state: 'changes', sessionId: 's1', startedAt: Date.now() - 60_000, summary: REPORT, session: null, outdated: false, ...over,
});

const open = (r: Review, onReview = vi.fn(async () => {})) => {
  render(<QueryClientProvider client={new QueryClient()}><ReviewControl review={r} onReview={onReview} /></QueryClientProvider>);
  fireEvent.click(screen.getByText('Review: request changes'));
  return onReview;
};

describe('a task review', () => {
  it('opens its report in the pane, as a PR review does', () => {
    open(review());
    fireEvent.click(screen.getByRole('button', { name: 'Read the report' }));
    const pane = usePaneStore.getState().pane;
    expect(pane?.kind).toBe('report');
    expect(pane && 'markdown' in pane ? pane.markdown : '').toBe(REPORT);
  });

  it('once the work has new commits since a review that reported, offers to review just those', async () => {
    const onReview = open(review({ outdated: true }));
    expect(screen.getByText('The work has new commits since this review.')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Review new commits' });
    expect(button.getAttribute('title')).toMatch(/only the commits since the last review/i);
    fireEvent.click(button);
    await waitFor(() => expect(onReview).toHaveBeenCalled());
  });

  it('with nothing new, Review again reviews it all again', () => {
    open(review());
    expect(screen.getByRole('button', { name: 'Review again' })).toBeTruthy();
  });

  it('says what it covered: the commits since the review before, or all of it when the history was rewritten', () => {
    open(review({ since: 'c1a2b3c4d5' }));
    expect(screen.getByText('This review covers the commits since c1a2b3c.')).toBeTruthy();
    cleanup();
    open(review({ rewritten: true }));
    expect(screen.getByText("The work's history was rewritten since the review before, so this one covers all of it.")).toBeTruthy();
  });
});
