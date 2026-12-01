import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SearchBox } from './SearchBox';

afterEach(cleanup);

/** A page's store in miniature: the trimmed query, and a button that clears it from outside the box. */
function Page() {
  const [query, setQuery] = useState('');
  return (
    <>
      <SearchBox placeholder="Filter" label="Filter rows" value={query} onChange={setQuery} />
      <output>{`[${query}]`}</output>
      <button type="button" onClick={() => setQuery('')}>Show all</button>
    </>
  );
}

const box = () => screen.getByRole<HTMLInputElement>('searchbox', { name: 'Filter rows' });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

describe('SearchBox', () => {
  it('reports the trimmed text as you type, and keeps what you typed in the box', () => {
    render(<Page />);
    type('fix ');
    expect(screen.getByText('[fix]')).toBeTruthy();
    expect(box().value).toBe('fix ');
    type('fix login');
    expect(screen.getByText('[fix login]')).toBeTruthy();
    expect(box().value).toBe('fix login');
  });

  it('empties the box when the page clears the query, as "Show all" does', () => {
    render(<Page />);
    type('nothing matches this');
    act(() => screen.getByRole('button', { name: 'Show all' }).click());
    expect(screen.getByText('[]')).toBeTruthy();
    expect(box().value).toBe('');
  });

  it('starts with the query already chosen, after a page change', () => {
    render(<SearchBox placeholder="Filter" label="Filter rows" value="kept" onChange={() => {}} />);
    expect(box().value).toBe('kept');
  });
});
