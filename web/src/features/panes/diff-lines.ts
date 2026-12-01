/** The hunks cut to `max` lines in all: each keeps what's left after the ones before it, and those past the limit are left out. */
export function firstLines<H extends { lines: readonly unknown[] }>(hunks: readonly H[], max: number): H[] {
  return hunks.reduce<{ used: number; kept: H[] }>((acc, hunk) => {
    const lines = hunk.lines.slice(0, Math.max(0, max - acc.used));
    return lines.length === 0 ? acc : { used: acc.used + lines.length, kept: [...acc.kept, { ...hunk, lines }] };
  }, { used: 0, kept: [] }).kept;
}
