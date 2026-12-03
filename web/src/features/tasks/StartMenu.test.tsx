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
    cleanup();
    expect(startWith(/Lead with Pydantic AI/)).toHaveBeenCalledWith('/code/shop', 'pydantic-ai');
    cleanup();
    expect(startWith(/Lead with Codex/)).toHaveBeenCalledWith('/code/shop', 'codex');
  });

  it('says a Codex lead runs on your own Codex setup, in its window', () => {
    render(<StartMenu task={task()} repos={REPOS} parent={null} onStart={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start ▾' }));
    fireEvent.click(screen.getByRole('radio', { name: /Lead with Codex/ }));
    expect(screen.getByRole('radio', { name: /Lead with Codex/ }).closest('label')?.textContent).toMatch(/its window/);
    expect(screen.getByText(/switchyard tmux session/).textContent).toMatch(/Codex/);
  });

  it('says where a Pydantic AI lead\'s model is chosen, and that it runs in the window', () => {
    render(<StartMenu task={task()} repos={REPOS} parent={null} onStart={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start ▾' }));
    fireEvent.click(screen.getByRole('radio', { name: /Lead with Pydantic AI/ }));
    expect(screen.getByRole('radio', { name: /Lead with Pydantic AI/ }).closest('label')?.textContent).toMatch(/Settings › Leads/);
    expect(screen.getByText(/switchyard tmux session/).textContent).toMatch(/Pydantic AI/);
  });

  it('offers no lead choices for a subtask: workers are one level deep', () => {
    render(<StartMenu task={task({ parentId: 'sy-parent' })} repos={REPOS} parent={null} onStart={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start ▾' }));
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
