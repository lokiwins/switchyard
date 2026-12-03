import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pillClass } from '../../components/Pill';
import type { Capabilities } from '../../lib/types';
import { taskActions } from './actions';
import { ChecksControl } from './ChecksControl';
import { TaskGroups } from './TaskGroups';
import { TaskRow, type RowContext } from './TaskRow';
import type { CheckResult, ShownTask, Work } from './types';

/*
 * The Tasks page carries its own look as utilities. These check what one
 * screenshot can't: how a row is laid out narrower than a tablet and on a
 * phone, and the states a row and its work can be in.
 */

afterEach(cleanup);

const classes = (el: Element | null | undefined) => (el?.getAttribute('class') ?? '').split(/\s+/);

const CONTEXT: RowContext = { today: new Date(2026, 10, 20).getTime(), caps: { tmux: true, terminal: 'tmux' } as Capabilities, repos: [{ name: 'shop', mainPath: '/code/shop' }], approvals: [] };

const task = (over: Partial<ShownTask> = {}): ShownTask => ({
  id: 'sy-abc123', title: 'Email a receipt', notes: 'After each charge', dueOn: null, links: [], work: [], state: 'not-started', start: null, ...over,
});

const work = (over: Partial<Work> = {}): Work => ({
  path: '/code/shop-sy-abc123', repoName: 'shop', branch: 'sy-abc123-receipt', live: [], recent: [], checks: [], checkNames: [], ...over,
});

function withQueries(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

/** The task's own row (its subtasks' rows come after it). */
const row = (shown: ShownTask): HTMLElement => {
  render(withQueries(<ul><TaskRow task={shown} context={CONTEXT} /></ul>));
  const [li] = screen.getAllByRole('listitem');
  if (!li) throw new Error('no row');
  return li;
};

describe('TaskRow', () => {
  it('narrower than a tablet puts the line under the title; on a phone keeps ⋯ beside the title', () => {
    const li = row(task());
    expect(classes(li)).toEqual(expect.arrayContaining([
      'grid-cols-[112px_minmax(200px,360px)_minmax(0,1fr)_108px_auto]', 'max-phone:grid-cols-[auto_minmax(0,1fr)_auto]',
    ]));
    expect(classes(screen.getByText('After each charge'))).toEqual(expect.arrayContaining(['max-tablet:row-start-2', 'max-phone:[grid-column:1/-1]']));
    const actions = screen.getByRole('button', { name: '⋯' }).parentElement;
    expect(classes(actions)).toEqual(expect.arrayContaining(['max-phone:[grid-column:3]', 'max-phone:row-start-1']));
  });

  it('shows the lead config file a lead you run yourself loads, with a button to copy its path', () => {
    const li = row(task({ leadConfig: '/cfg/leads/sy-abc123.mcp.json' }));
    expect(within(li).getByText('/cfg/leads/sy-abc123.mcp.json')).toBeTruthy();
    expect(within(li).getByRole('button', { name: /Copy lead config/ })).toBeTruthy();
    cleanup();
    expect(within(row(task())).queryByText(/Lead config/)).toBeNull();
  });

  it('says when a lead switchyard runs is running, and once it has ended offers to restart it in the same repo', () => {
    const start = vi.spyOn(taskActions, 'start').mockResolvedValue(undefined);
    expect(within(row(task({ work: [work()], harnessLead: { harness: 'pydantic-ai', running: true } }))).getByText('Pydantic AI lead running')).toBeTruthy();
    cleanup();
    expect(within(row(task({ work: [work()], harnessLead: { harness: 'codex', running: true } }))).getByText('Codex lead running')).toBeTruthy();
    cleanup();
    const li = row(task({ work: [work()], harnessLead: { harness: 'codex', running: false } }));
    expect(within(li).getByText('Codex lead ended')).toBeTruthy();
    fireEvent.click(within(li).getByRole('button', { name: 'Restart lead' }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: 'sy-abc123' }), '/code/shop', 'codex');
    cleanup();
    expect(within(row(task({ work: [work()], harnessLead: null }))).queryByText(/ lead (running|ended)/)).toBeNull();
    expect(within(row(task({ work: [work()], harnessLead: { harness: 'pydantic-ai', running: false }, closedAs: 'done' }))).queryByRole('button', { name: 'Restart lead' })).toBeNull();
    start.mockRestore();
  });

  it('shows on the lead\'s own row each worker that needs you, with its prompt\'s controls', () => {
    const asking = { sessionId: 's9', pid: 1, cwd: '/code/shop-w1', status: 'idle', needsYou: true, statusUpdatedAt: 0 };
    const worker = task({ id: 'sy-w1', title: 'Write the guide', parentId: 'sy-abc123', state: 'needs-you', work: [work({ path: '/code/shop-w1', live: [asking] })] });
    const quiet = task({ id: 'sy-w2', title: 'Add a licence', parentId: 'sy-abc123', state: 'working', work: [work({ path: '/code/shop-w2', live: [{ ...asking, sessionId: 's8', needsYou: false, status: 'busy' }] })] });
    const approvals = [{ id: 'a1', sessionId: 's9', toolName: 'Bash', summary: 'npm test' }];
    render(withQueries(<ul><TaskRow task={task({ subtasks: [worker, quiet] })} context={{ ...CONTEXT, approvals }} /></ul>));
    const asks = document.querySelectorAll('[data-worker-asks]');
    expect(asks).toHaveLength(1);
    const line = asks[0] as HTMLElement;
    expect(line.textContent).toMatch(/Write the guide needs you/);
    expect(within(line).getByRole('button', { name: 'Allow' })).toBeTruthy();
    expect(within(line).getByRole('button', { name: 'Deny' })).toBeTruthy();
  });

  it('folds a lead\'s ended workers into a count you click to show them; the rest show as they are', () => {
    const sub = (id: string, title: string, state: string) => task({ id, title, parentId: 'sy-abc123', state });
    row(task({ subtasks: [sub('sy-w1', 'Write the guide', 'working'), sub('sy-w2', 'Add a licence', 'ended'), sub('sy-w3', 'Fix the typo', 'ended')] }));
    expect(screen.getByText('Write the guide')).toBeTruthy();
    expect(screen.queryByText('Add a licence')).toBeNull();
    const fold = screen.getByRole('button', { name: /2 ended workers/ });
    fireEvent.click(fold);
    expect(screen.getByText('Add a licence')).toBeTruthy();
    expect(screen.getByText('Fix the typo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Hide 2 ended workers/ }));
    expect(screen.queryByText('Fix the typo')).toBeNull();
  });

  it('shows no fold when no worker has ended', () => {
    row(task({ subtasks: [task({ id: 'sy-w1', title: 'Write the guide', parentId: 'sy-abc123', state: 'working' })] }));
    expect(screen.queryByRole('button', { name: /ended worker/ })).toBeNull();
  });

  it('on a phone leaves out an empty line or due day rather than an empty row', () => {
    const due = row(task({ notes: '' })).querySelector('[data-due]');
    expect(classes(due)).toContain('max-phone:empty:hidden');
  });

  it('greys a done task\'s title and strikes a dropped one through', () => {
    row(task({ state: 'done', closedAs: 'done' }));
    expect(classes(screen.getByRole('button', { name: 'Email a receipt' }))).toContain('text-gray-500');
    cleanup();
    row(task({ state: 'dropped', closedAs: 'dropped' }));
    expect(classes(screen.getByRole('button', { name: 'Email a receipt' }))).toEqual(expect.arrayContaining(['text-gray-500', 'line-through']));
    cleanup();
    row(task());
    expect(classes(screen.getByRole('button', { name: 'Email a receipt' }))).toContain('text-gray-900');
  });

  it('marks a ticket link with its tracker\'s colour, and a link it can\'t place plainly', () => {
    row(task({ links: ['https://app.clickup.com/t/86b4fx1', 'https://example.com/x'] }));
    expect(classes(screen.getByRole('link', { name: /ClickUp/ }))).toContain('[--tracker:#7b68ee]');
    expect(classes(screen.getByRole('link', { name: 'example.com' })).some((c) => c.startsWith('[--tracker'))).toBe(false);
  });

  it('colours a due day by how near it is', () => {
    const due = row(task({ dueOn: '2026-11-19' })).querySelector('[data-due]');
    expect(classes(due)).toEqual(expect.arrayContaining(['text-red', 'font-semibold']));
    expect(classes(due)).not.toContain('text-gray-500');
  });

  it('sets its work under its title, and its subtasks in, with a rule down the side', () => {
    const li = row(task({ work: [work()], subtasks: [task({ id: 'sy-sub1', title: 'Its subtask' })] }));
    expect(classes(within(li).getByLabelText('Work on this task'))).toEqual(expect.arrayContaining(['[grid-column:2/-1]', 'max-tablet:[grid-column:1/-1]']));
    const subs = within(li).getByRole('list', { name: 'Subtasks of Email a receipt' });
    expect(classes(subs)).toEqual(expect.arrayContaining(['border-l-2', 'list-none']));
    expect(classes(within(subs).getByRole('listitem'))).toContain('py-2');
  });

  it('strikes a closed PR through', () => {
    row(task({ work: [work({ pr: { url: 'https://github.com/o/r/pull/9', number: 9, state: 'CLOSED' } })] }));
    expect(classes(screen.getByRole('link', { name: '#9' }))).toEqual(expect.arrayContaining(['line-through', 'text-gray-500']));
  });
});

describe('TaskGroups', () => {
  it('colours a group\'s head by what it holds, and folds Done with an arrow', () => {
    render(withQueries(<TaskGroups searching={false} context={CONTEXT} groups={[
      { key: 'needs-you', label: 'Needs you', tasks: [task()] },
      { key: 'overdue', label: 'Overdue', tasks: [] },
      { key: 'done', label: 'Done', tasks: [] },
    ]} />));
    expect(classes(screen.getByRole('heading', { name: /Needs you/ }))).toContain('text-amber');
    expect(classes(screen.getByRole('heading', { name: /Overdue/ }))).toContain('text-red');
    const done = screen.getByText('Done', { selector: 'summary' });
    expect(classes(done)).toEqual(expect.arrayContaining(["before:content-['▸']", "group-open:before:content-['▾']"]));
  });
});

describe('ChecksControl', () => {
  it('offers a paused task\'s latest session to resume, as the Agents page does, beside Open ▾', () => {
    const latest = { sessionId: 'aaaaaaaa-0000-0000-0000-000000000001', updatedAt: 2, resumeCommand: 'claude --resume a' };
    const older = { sessionId: 'aaaaaaaa-0000-0000-0000-000000000002', updatedAt: 1, resumeCommand: 'claude --resume b' };
    row(task({ state: 'paused', work: [work({ recent: [latest, older] })] }));
    expect(screen.getByRole('button', { name: 'Resume' }).getAttribute('title')).toBe('Resume this session in a new tab of the switchyard tmux session');
    expect(screen.getByRole('button', { name: 'Open ▾' })).toBeTruthy();
  });

  it('offers nothing to resume when the work has no session to go back to', () => {
    row(task({ state: 'paused', work: [work()] }));
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open ▾' })).toBeTruthy();
  });

  it('tints a check\'s badge by its result', () => {
    const check = (state: CheckResult['state']): CheckResult => ({ name: 'test', command: 'npm test', state, startedAt: 1, finishedAt: 2 });
    render(withQueries(<ChecksControl checks={[check('failed')]} names={['test']} onRun={async () => undefined} />));
    expect(classes(screen.getByText(/test/, { selector: 'summary' }))).toEqual(expect.arrayContaining(['text-red', 'bg-red-soft']));
  });
});

describe('Pill', () => {
  it('has a tone in a tracker status\'s own colour', () => {
    expect(pillClass('status')).toContain('var(--status');
    expect(pillClass('status')).not.toContain('bg-neutral-soft');
  });
});

