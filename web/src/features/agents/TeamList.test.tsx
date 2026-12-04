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

  it('says what each teammate is doing, when its hooks have told, and lists the team\'s tasks, done ones ticked', () => {
    render(<TeamList lead="Ship the docs" team={{ name: 'session-1111', members: [
      { name: 'writer', agentType: null, backend: 'in-process', state: 'idle' },
      { name: 'checker', agentType: null, backend: 'in-process', state: 'working' },
    ], tasks: [
      { id: '1', subject: 'Write HELLO.md', owner: 'writer', done: true },
      { id: '2', subject: 'Check HELLO.md', owner: null, done: false },
    ] }} />);
    const rows = within(screen.getByRole('list', { name: 'Team of Ship the docs' })).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Teammate writer · in the lead\'s terminal · idle',
      'Teammate checker · in the lead\'s terminal · working',
      '✓ Write HELLO.md · writer',
      '○ Check HELLO.md',
    ]);
  });

  it('is nothing at all when the lead has no team, or a team of no one yet', () => {
    const { container } = render(<TeamList lead="Ship the docs" team={null} />);
    expect(container.innerHTML).toBe('');
    render(<TeamList lead="Ship the docs" team={{ name: 'session-1111', members: [] }} />);
    expect(container.innerHTML).toBe('');
  });
});
