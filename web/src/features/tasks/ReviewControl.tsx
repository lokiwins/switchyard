import { useMutation } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { LiveTime } from '../../components/LiveTime';
import { openPane } from '../../stores/panes';
import { reviewLabel } from './review-status';
import type { Review } from './types';
import { Button } from '../../components/Button';
import { resultBodyClass, resultClass, resultMetaClass, resultSummaryClass } from './badge';

/*
 * A worktree's review (see src/review.js): Review to start one; then its
 * badge, opening to the reviewer's report, what it covered, its session's
 * controls while it runs, and Review again once it's done (or, once the work
 * has new commits, Review new commits: just those, checked against the last report).
 */

function ReviewButton({ label, title, onReview }: { label: string; title: string; onReview: () => Promise<unknown> }) {
  const start = useMutation({ mutationFn: onReview });
  return (
    <Button type="button" variant="secondary" size="sm" disabled={start.isPending} onClick={() => start.mutate()} title={title}>
      {label}
    </Button>
  );
}

const FIRST_TITLE = 'A second Claude reads this work, without changing it, following Settings › Review Agent Configuration, and reports what it finds';

/** `controls` are the running reviewer's session's (answer its prompts, Terminal, Jump…); `firstTitle` says what Review does. */
export function ReviewControl({ review, onReview, controls, heading = 'Review', firstTitle = FIRST_TITLE }: {
  review?: Review | null; onReview: () => Promise<unknown>; controls?: ReactNode; heading?: string; firstTitle?: string;
}) {
  if (!review) return <ReviewButton label="Review" title={firstTitle} onReview={onReview} />;
  const { text, tone } = reviewLabel(review);
  const running = review.state === 'reviewing' || Boolean(review.session);
  // New commits on top of a review that reported are re-reviewed on their own (the server reviews it all if the history was rewritten).
  const newCommits = Boolean(review.outdated && review.summary);
  const readReport = () => openPane({ kind: 'report', heading, sub: text, markdown: review.summary ?? '' });
  return (
    <details className={resultClass}>
      <summary className={resultSummaryClass(tone)} title="What the reviewer said">{text}</summary>
      <div className={resultBodyClass}>
        <p className={resultMetaClass}><LiveTime since={review.startedAt} prefix="started " /></p>
        {review.since && <p className={resultMetaClass}>{`This review covers the commits since ${review.since.slice(0, 7)}.`}</p>}
        {review.rewritten && <p className={resultMetaClass}>The work&apos;s history was rewritten since the review before, so this one covers all of it.</p>}
        {review.outdated && <p className={resultMetaClass}>The work has new commits since this review.</p>}
        {/* Kept in the panel and named, apart from the work's own session's Terminal and Jump on the line. */}
        <div className="flex flex-wrap items-center gap-2">
          {review.summary && <Button type="button" variant="secondary" size="sm" onClick={readReport}>Read the report</Button>}
          {controls && <><span className={resultMetaClass}>The reviewer&apos;s session:</span>{controls}</>}
          {!running && (newCommits
            ? <ReviewButton label="Review new commits" onReview={onReview}
              title="Only the commits since the last review, checked against what it raised; ends the last reviewer if its terminal is still open" />
            : <ReviewButton label="Review again" onReview={onReview} title="Review all of this work again" />)}
        </div>
      </div>
    </details>
  );
}
