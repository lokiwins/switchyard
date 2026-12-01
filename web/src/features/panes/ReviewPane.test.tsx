import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, LiveSession } from '../../lib/types';
import { usePaneStore } from '../../stores/panes';
import { useToastStore } from '../../stores/toast';
import { stubModalDialogs } from '../../test-support/dialogs';
import { ReviewPane } from './ReviewPane';

/*
 * "Review": a waiting permission prompt in full, then Allow, or Deny with a
 * reason Claude can act on.
 */

const APPROVAL: Approval = { id: 'a1', sessionId: 's1', toolName: 'Edit', summary: 'README.md' };
const SESSION: LiveSession = { sessionId: 's1', pid: 1, cwd: '/code/shop', status: 'idle', statusUpdatedAt: 0 };

const DIFF_DETAIL = {
  kind: 'diff', toolName: 'Edit', markdown: '# Shop\n\nNow with **tests**.', note: null,
  diff: { added: 1, removed: 1, hunks: [{ oldStart: 1, newStart: 1, lines: [
    { type: '-', old: 1, text: '# Shop' }, { type: '+', new: 1, text: '# Shop, tested' },
  ] }] },
};

let detail: unknown = DIFF_DETAIL;
let detailStatus = 200;
let decided: Array<Record<string, unknown>> = [];
let refuseDecision: string | null = null;

beforeAll(stubModalDialogs);

beforeEach(() => {
  detail = DIFF_DETAIL;
  detailStatus = 200;
  decided = [];
  refuseDecision = null;
  useToastStore.setState({ toast: null });
  usePaneStore.getState().open({ kind: 'review', approval: APPROVAL, session: SESSION });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/approvals/detail')) {
      if (detailStatus !== 200) return new Response(JSON.stringify({ success: false, error: 'That prompt was answered in its terminal' }), { status: detailStatus });
      return new Response(JSON.stringify({ success: true, data: detail }));
    }
    decided.push(JSON.parse(String(init?.body)));
    if (refuseDecision) return new Response(JSON.stringify({ success: false, error: refuseDecision }), { status: 409 });
    return new Response(JSON.stringify({ success: true, data: {} }));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function showPane() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ReviewPane approval={APPROVAL} session={SESSION} />
    </QueryClientProvider>,
  );
}

const paneOpen = () => usePaneStore.getState().pane !== null;
const toastShown = () => useToastStore.getState().toast?.message;

describe('what it shows', () => {
  it('an edit as a diff, counted in the header, and a Markdown file rendered too', async () => {
    showPane();
    expect(await screen.findByText('# Shop, tested')).toBeTruthy();
    expect(screen.getByText('+1 −1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rendered', hidden: true }));
    expect(screen.getByText('tests').tagName).toBe('STRONG');
  });

  it('a command in full', async () => {
    detail = { kind: 'command', toolName: 'Bash', command: 'npm run deploy -- --prod' };
    showPane();
    expect(await screen.findByText('npm run deploy -- --prod')).toBeTruthy();
  });

  it("why it can't show the prompt, when the server says", async () => {
    detailStatus = 410;
    showPane();
    expect(await screen.findByText('That prompt was answered in its terminal')).toBeTruthy();
  });
});

describe('answering', () => {
  it('Allow allows it once, says so, and closes the pane', async () => {
    showPane();
    fireEvent.click(screen.getByRole('button', { name: 'Allow', hidden: true }));
    await waitFor(() => expect(paneOpen()).toBe(false));
    expect(decided).toEqual([{ id: 'a1', behavior: 'allow' }]);
    expect(toastShown()).toBe('Allowed Edit');
  });

  it('Deny sends the reason, trimmed, so Claude adjusts instead of stopping', async () => {
    showPane();
    fireEvent.change(screen.getByPlaceholderText(/Reason \(optional\)/), { target: { value: '  keep the old heading  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deny', hidden: true }));
    await waitFor(() => expect(paneOpen()).toBe(false));
    expect(decided).toEqual([{ id: 'a1', behavior: 'deny', message: 'keep the old heading' }]);
    expect(toastShown()).toBe('Denied Edit');
  });

  it('Deny with no reason sends none', async () => {
    showPane();
    fireEvent.change(screen.getByPlaceholderText(/Reason \(optional\)/), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deny', hidden: true }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toEqual({ id: 'a1', behavior: 'deny' });
  });

  it('a refusal (answered meanwhile in the terminal) is shown, and the pane stays', async () => {
    refuseDecision = 'That prompt is no longer waiting';
    showPane();
    fireEvent.click(screen.getByRole('button', { name: 'Allow', hidden: true }));
    await waitFor(() => expect(toastShown()).toBe('That prompt is no longer waiting'));
    expect(paneOpen()).toBe(true);
  });
});
