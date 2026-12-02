import { expect, test } from 'vitest';
import { reviewLabel } from './review-status';

test("a review's badge says how it went, in the words a PR's review uses", () => {
  expect(reviewLabel({ state: 'reviewing' })).toStrictEqual({ text: 'Reviewing…', tone: 'is-running' });
  expect(reviewLabel({ state: 'approve' })).toStrictEqual({ text: 'Review: approve', tone: 'is-passed' });
  expect(reviewLabel({ state: 'changes' })).toStrictEqual({ text: 'Review: request changes', tone: 'is-failed' });
  expect(reviewLabel({ state: 'clarify' })).toStrictEqual({ text: 'Review: needs clarification', tone: 'is-needs-you' });
  expect(reviewLabel({ state: 'no verdict' })).toStrictEqual({ text: 'Review: no verdict', tone: 'is-stale' });
});

test('a reviewer waiting on you says so', () => {
  expect(reviewLabel({ state: 'needs you' })).toStrictEqual({ text: 'Review: needs you', tone: 'is-needs-you' });
});
