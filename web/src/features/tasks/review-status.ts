/*
 * The words for a worktree's review (see src/review.js), kept apart from the
 * DOM so they can be tested: the verdicts are a PR review's, as every review
 * follows the same instructions.
 */

import type { Review } from './types';

interface Badge { text: string; tone: string }
const NO_VERDICT: Badge = { text: 'Review: no verdict', tone: 'is-stale' };

const LABELS: Record<Review['state'], Badge> = {
  reviewing: { text: 'Reviewing…', tone: 'is-running' },
  'needs you': { text: 'Review: needs you', tone: 'is-needs-you' },
  approve: { text: 'Review: approve', tone: 'is-passed' },
  changes: { text: 'Review: request changes', tone: 'is-failed' },
  clarify: { text: 'Review: needs clarification', tone: 'is-needs-you' },
  'no verdict': NO_VERDICT,
};

/** A review's badge: its words and a tone class, as a check's (see check-status.ts). */
export const reviewLabel = (review: Pick<Review, 'state'>): Badge => LABELS[review.state] ?? NO_VERDICT;
