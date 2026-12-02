import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StartMenu } from './StartMenu';
import type { ShownTask } from './types';

afterEach(cleanup);

const REPOS = [{ name: 'shop', mainPath: '/code/shop' }];

const task = (over: Partial<ShownTask> = {}): ShownTask => ({
  id: 'sy-abc123', title: 'Email a receipt', notes: '', dueOn: null, links: [], work: [], state: 'not-started', start: null, ...over,
});

function startWith(choice: RegExp | null, shown = task()) {
  const onStart = vi.fn();
  render(<StartMenu task={shown} repos={REPOS} parent={null} onStart={onStart} />);
  fireEvent.click(screen.getByRole('button', { name: 'Start ▾' }));
  if (choice) fireEvent.click(screen.getByRole('radio', { name: choice }));
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  return onStart;
}

describe('StartMenu', () => {
  it('starts Claude on the task, as its lead, or makes the worktree and config for a lead you run yourself', () => {
    expect(startWith(null)).toHaveBeenCalledWith('/code/shop', false);
    cleanup();
    expect(startWith(/Start as lead/)).toHaveBeenCalledWith('/code/shop', true);
    cleanup();
    expect(startWith(/Lead from outside/)).toHaveBeenCalledWith('/code/shop', 'outside');
  });

  it('offers no lead choices for a subtask: workers are one level deep', () => {
    render(<StartMenu task={task({ parentId: 'sy-parent' })} repos={REPOS} parent={null} onStart={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start ▾' }));
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
