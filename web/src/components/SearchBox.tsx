import { useState } from 'react';

/** A search field's look without its width, for one that sizes itself (the graph's Find). */
export const searchInputBaseClass = [
  '[font-family:inherit] [line-height:inherit] text-sm px-2.5 py-1 max-w-full border-0 rounded-sm bg-surface-sunken text-gray-900',
  'shadow-[inset_0_0_0_1px_var(--divider)] placeholder:text-gray-400',
].join(' ');

/** A page's search field: a fixed width, and on a phone the whole row. */
export const searchInputClass = `${searchInputBaseClass} w-60 max-phone:w-full`;

/**
 * A page's search box: it filters as you type, reporting the trimmed text (the
 * page defers the lists, so typing stays quick). `value` is the page's query as
 * stored, not deferred: the box keeps what you typed, spaces and all, and takes
 * `value` only when the page changes it, as "Show all" does when it clears it.
 */
export function SearchBox({ placeholder, label, value, onChange }: {
  placeholder: string;
  label: string;
  value: string;
  onChange: (query: string) => void;
}) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if (value !== text.trim()) setText(value);
  }
  return (
    <input id="search" type="search" className={searchInputClass} placeholder={placeholder} aria-label={label} value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(event.target.value.trim());
      }} />
  );
}
