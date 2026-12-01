import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../lib/query';
import { CLOCK_MS } from '../../lib/time';
import { TASKS_KEY } from './api';
import { TasksPage } from './TasksPage';
import type { HubData } from './types';

/*
 * A Tasks row draws again only when something it shows changed: not each time
 * the page's clock ticks, and not for a poll that brought nothing new.
 */

const renders = new Map<string, number>();

// Counts each row's own drawing: TaskRow works out its due label once each time it draws.
vi.mock('./logic', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logic')>();
  return {
    ...actual,
    rowDue: (...args: Parameters<typeof actual.rowDue>) => {
      const [task] = args;
      renders.set(task.id, (renders.get(task.id) ?? 0) + 1);
      return actual.rowDue(...args);
    },
  };
});

const TODAY = '2026-12-01';

function hubData(checkedAt: number, titles: Record<string, string> = {}): HubData {
  const task = (id: string, dueOn: string | null) => ({
    id, title: titles[id] ?? `Task ${id}`, notes: '', dueOn, links: [], state: 'not-started', start: null,
    work: [{ path: `/code/shop-${id}`, repoName: 'shop', branch: `${id}-branch`, live: [], recent: [] }],
  });
  return {
    tasks: [task('t1', TODAY), task('t2', null), task('t3', '2026-12-05')] as unknown as HubData['tasks'],
    checkedAt,
    capabilities: { tmux: true } as HubData['capabilities'],
    repos: [{ name: 'shop', mainPath: '/code/shop' }],
    approvals: [],
    checks: { '/code/shop-t1': [{ name: 'test', state: 'passed' }] } as unknown as HubData['checks'],
    checkNames: { shop: ['test'] },
    taskStarts: [],
    worktreeChoices: [],
  };
}

let polls = 0;
let titles: Record<string, string> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00`));
  renders.clear();
  polls = 0;
  titles = {};
  queryClient.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
    if (url.startsWith('/api/hub/tasks')) {
      polls += 1;
      return ok(hubData(1000 + polls, titles));
    }
    if (url === '/api/task-tools') return ok({ tools: [] });
    return ok({});
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function showPage() {
  render(<QueryClientProvider client={queryClient}><TasksPage /></QueryClientProvider>);
  await screen.findByText('Task t1');
  // The clock's first reading was taken when it was imported, before the test's date was set: one tick picks that up.
  await act(async () => { vi.advanceTimersByTime(CLOCK_MS); });
  return new Map(renders);
}

const poll = () => act(async () => { await queryClient.refetchQueries({ queryKey: TASKS_KEY }); });

describe('Tasks rows', () => {
  it("don't draw again as the page's clock ticks", async () => {
    const before = await showPage();
    await act(async () => { vi.advanceTimersByTime(CLOCK_MS * 3); });
    expect(renders).toEqual(before);
  });

  it("don't draw again for a poll that brought nothing new", async () => {
    const before = await showPage();
    await poll();
    expect(polls).toBe(2);
    expect(renders).toEqual(before);
  });

  it('only the row whose task changed draws again', async () => {
    const before = await showPage();
    titles = { t2: 'Task t2, renamed' };
    await poll();
    await screen.findByText('Task t2, renamed');
    expect(renders.get('t1')).toBe(before.get('t1'));
    expect(renders.get('t3')).toBe(before.get('t3'));
    expect(renders.get('t2')).toBeGreaterThan(before.get('t2') ?? 0);
  });

  it('a new day moves a task to its new group and label', async () => {
    await showPage();
    expect(screen.getByRole('heading', { name: /today/i })).toBeTruthy();
    await act(async () => {
      vi.setSystemTime(new Date('2026-12-02T09:00:00'));
      vi.advanceTimersByTime(CLOCK_MS);
    });
    expect(screen.getByRole('heading', { name: /overdue/i })).toBeTruthy();
  });
});
