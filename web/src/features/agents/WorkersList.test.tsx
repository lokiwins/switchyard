import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkersList } from './WorkersList';

afterEach(cleanup);

describe('WorkersList', () => {
  it('lists a lead\'s running workers, and folds the ended ones into a count you click to show them', () => {
    render(<WorkersList lead="Ship the docs" running={[<li key="w1">Write the guide</li>]} ended={[<li key="w2">Add a licence</li>, <li key="w3">Fix the typo</li>]} />);
    const list = screen.getByRole('list', { name: 'Workers of Ship the docs' });
    expect(within(list).getByText('Write the guide')).toBeTruthy();
    expect(within(list).queryByText('Add a licence')).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /2 ended workers/ }));
    expect(within(list).getByText('Add a licence')).toBeTruthy();
  });

  it('is nothing at all when the lead has no workers', () => {
    const { container } = render(<WorkersList lead="Ship the docs" running={[]} ended={[]} />);
    expect(container.innerHTML).toBe('');
  });
});
