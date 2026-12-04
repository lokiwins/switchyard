import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EndedFold } from './EndedFold';

afterEach(cleanup);

const rows = (...titles: string[]) => titles.map((t) => <li key={t}>{t}</li>);

describe('EndedFold', () => {
  it('folds ended rows into a count you click to show them, and again to hide them', () => {
    render(<ul><EndedFold noun="ended worker">{rows('Add a licence', 'Fix the typo')}</EndedFold></ul>);
    expect(screen.queryByText('Add a licence')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2 ended workers ▸' }));
    expect(screen.getByText('Add a licence')).toBeTruthy();
    expect(screen.getByText('Fix the typo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide 2 ended workers ▴' }));
    expect(screen.queryByText('Fix the typo')).toBeNull();
  });

  it('says one in the singular, and shows nothing when none has ended', () => {
    render(<ul><EndedFold noun="ended worker">{rows('Add a licence')}</EndedFold></ul>);
    expect(screen.getByRole('button', { name: '1 ended worker ▸' })).toBeTruthy();
    cleanup();
    const { container } = render(<ul><EndedFold noun="ended worker">{[]}</EndedFold></ul>);
    expect(container.querySelector('li')).toBeNull();
  });
});
