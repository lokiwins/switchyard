import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TeamList } from './TeamList';

afterEach(cleanup);

describe('TeamList', () => {
  it('lists a lead\'s teammates under it: each one\'s name, its kind of agent, and where it runs', () => {
    render(<TeamList lead="Ship the docs" team={{ name: 'session-1111', members: [
      { name: 'writer', agentType: 'general-purpose', backend: 'in-process' },
      { name: 'checker', agentType: 'reviewer', backend: 'tmux' },
      { name: 'odd', agentType: null, backend: null },
    ] }} />);
    const list = screen.getByRole('list', { name: 'Team of Ship the docs' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Teammate writer · general-purpose · in the lead\'s terminal',
      'Teammate checker · reviewer · in its own pane',
      'Teammate odd',
    ]);
  });

  it('is nothing at all when the lead has no team, or a team of no one yet', () => {
    const { container } = render(<TeamList lead="Ship the docs" team={null} />);
    expect(container.innerHTML).toBe('');
    render(<TeamList lead="Ship the docs" team={{ name: 'session-1111', members: [] }} />);
    expect(container.innerHTML).toBe('');
  });
});
