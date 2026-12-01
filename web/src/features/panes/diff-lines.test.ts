import { expect, test } from 'vitest';
import { firstLines } from './diff-lines';

const hunk = (start: number, count: number) => ({ start, lines: Array.from({ length: count }, (_, i) => `line ${start + i}`) });

test('hunks within the limit are kept whole', () => {
  const hunks = [hunk(1, 2), hunk(10, 3)];
  expect(firstLines(hunks, 5)).toEqual(hunks);
});

test('the hunk that crosses the limit is cut, and the ones after it are left out', () => {
  const shown = firstLines([hunk(1, 2), hunk(10, 3), hunk(20, 4)], 4);
  expect(shown.map((h) => [h.start, h.lines.length])).toEqual([[1, 2], [10, 2]]);
  expect(shown[1]!.lines).toEqual(['line 10', 'line 11']);
});

test('the hunks given are not changed', () => {
  const hunks = [hunk(1, 3)];
  firstLines(hunks, 1);
  expect(hunks[0]!.lines).toHaveLength(3);
});
