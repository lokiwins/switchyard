import { expect, test } from 'vitest';
import {
  DEFAULT_REVIEW_INSTRUCTIONS, REVIEW_PLACEHOLDERS, fillInstructions, parseReviewVerdict, sinceLastReview, unknownPlaceholders,
  type ChangeFacts,
} from './review-instructions.ts';

const PR: ChangeFacts = {
  what: 'Pull request acme/shop#7 by sam, https://github.com/acme/shop/pull/7', title: 'Round totals half up',
  description: 'Totals were off by a cent.', base: 'origin/main', head: 'fix-totals', files: ['src/totals.js', 'test/totals.test.js'],
  pr: { repo: 'acme/shop', number: 7, url: 'https://github.com/acme/shop/pull/7', author: 'sam', base: 'main' },
};
const TASK: ChangeFacts = {
  what: 'Task sy-abc123 in shop, on branch sy-abc123-fix', title: 'Fix the login redirect', description: 'Back to where you were.',
  base: 'origin/main', head: 'sy-abc123-fix', files: ['src/login.js'],
};

test('one set of instructions for every review: the default uses only the change placeholders', () => {
  expect(unknownPlaceholders(DEFAULT_REVIEW_INSTRUCTIONS)).toEqual([]);
  for (const name of Object.keys(REVIEW_PLACEHOLDERS)) expect(DEFAULT_REVIEW_INSTRUCTIONS).toContain(`{{${name}}}`);
  expect(DEFAULT_REVIEW_INSTRUCTIONS).not.toMatch(/\{\{pr\./);
});

test('the default instructions ask for the verdict switchyard reads, and say not to change or post anything', () => {
  for (const words of ['`Approve`', '`Request Changes`', '`Needs Clarification`', "Don't change any files", 'GitHub']) {
    expect(DEFAULT_REVIEW_INSTRUCTIONS).toContain(words);
  }
});

test("placeholders are filled from the change: a PR's facts, or a task's", () => {
  const template = '{{change.what}} | {{ change.title }} | {{change.base}}...{{change.head}}\n{{change.files}}\n{{change.description}}';
  expect(fillInstructions(template, PR)).toBe('Pull request acme/shop#7 by sam, https://github.com/acme/shop/pull/7 | Round totals half up | origin/main...fix-totals\n- src/totals.js\n- test/totals.test.js\nTotals were off by a cent.');
  expect(fillInstructions(template, TASK)).toBe('Task sy-abc123 in shop, on branch sy-abc123-fix | Fix the login redirect | origin/main...sy-abc123-fix\n- src/login.js\nBack to where you were.');
});

test('instructions written for the old {{pr.…}} placeholders still fill: from the PR, empty where a task has none', () => {
  const old = '{{pr.repo}}#{{pr.number}} by {{pr.author}}, {{pr.url}}: {{pr.title}} into {{pr.base}}\n{{pr.body}}\n{{pr.files}}';
  expect(fillInstructions(old, PR)).toBe('acme/shop#7 by sam, https://github.com/acme/shop/pull/7: Round totals half up into main\nTotals were off by a cent.\n- src/totals.js\n- test/totals.test.js');
  expect(fillInstructions('{{pr.repo}}#{{pr.number}}: {{pr.title}}', TASK)).toBe('#: Fix the login redirect');
  expect(unknownPlaceholders(old)).toEqual([]);
});

test('an empty description and no files still read sensibly', () => {
  expect(fillInstructions('{{change.description}}|{{change.files}}', { ...TASK, description: '  ', files: [] })).toBe('(no description)|(no files listed)');
});

test('a long file list is cut, saying how many more', () => {
  const files = Array.from({ length: 305 }, (_, i) => `f${i}.js`);
  const text = fillInstructions('{{change.files}}', { ...TASK, files });
  expect(text.split('\n')).toHaveLength(301);
  expect(text.endsWith('…and 5 more')).toBe(true);
});

test("a placeholder switchyard doesn't know is reported, once", () => {
  expect(unknownPlaceholders('{{change.title}} {{pr.labels}} {{ticket}} {{pr.labels}}')).toEqual(['pr.labels', 'ticket']);
});

test('a re-review is told to review only the commits since the last one, and to check what it raised', () => {
  const text = sinceLastReview('abc1234def', '/config/reviews/x.previous.md');
  expect(text).toContain('### Since the last review');
  expect(text).toContain('git log abc1234def..HEAD');
  expect(text).toContain('git diff abc1234def..HEAD');
  expect(text).toContain('/config/reviews/x.previous.md');
});

test('the verdict is the last one the reply gives', () => {
  expect(parseReviewVerdict('**Summary:** …\n**Verdict:** `Approve` — small and tested.')).toBe('approve');
  expect(parseReviewVerdict('- **Verdict:** Request Changes, the migration drops a column')).toBe('changes');
  expect(parseReviewVerdict('Verdict: needs clarification (what should happen offline?)')).toBe('clarify');
  expect(parseReviewVerdict('Not `Approve` yet.\n\n**Verdict:** `Request Changes`')).toBe('changes');
  for (const text of [null, '', 'Looks fine to me', 'I approve']) expect(parseReviewVerdict(text)).toBe(null);
});

test("the instructions' own Verdict line, quoted back, isn't taken for the verdict", () => {
  const quoted = '- **Verdict:** `Approve`, `Request Changes`, or `Needs Clarification` + brief reason.';
  expect(parseReviewVerdict(`**Verdict:** \`Request Changes\`: no tests.\n\nYou asked for:\n${quoted}`)).toBe('changes');
  expect(parseReviewVerdict(quoted)).toBe(null);
});
