import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../lib/query';
import { useToastStore } from '../../stores/toast';
import { VALUES } from '../../test-support/settings';
import { SettingsPage } from './SettingsPage';

/* The Settings page: what's saved, editing it, saving (or the server saying what's wrong), and undoing. */

let saves: Array<Record<string, unknown>> = [];
let refuseSave: string | null = null;

beforeEach(() => {
  saves = [];
  refuseSave = null;
  queryClient.clear();
  useToastStore.setState({ toast: null });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
    if (url === '/api/settings') {
      return ok({ values: VALUES, defaults: VALUES, roots: ['/Users/me/work'], rootsFromEnv: false, port: 4477, claudeDir: '/Users/me/.claude', configPath: '/Users/me/switchyard/config.json' });
    }
    if (url === '/api/settings/github-repos') return ok({ connected: true, error: null, repos: [] });
    if (url === '/api/settings/save') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      saves.push(body);
      if (refuseSave) return new Response(JSON.stringify({ success: false, error: refuseSave }), { status: 400 });
      return ok({ values: { ...VALUES, ...body }, defaults: VALUES, roots: body.roots, rootsFromEnv: false });
    }
    return ok({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function page() {
  return render(<QueryClientProvider client={queryClient}><SettingsPage /></QueryClientProvider>);
}

const folders = () => screen.getByRole('textbox', { name: /^Folders to look for repos in/ }) as HTMLTextAreaElement;
const saveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
const saveState = () => document.getElementById('save-state')?.textContent;

describe('Settings', () => {
  it('shows what is saved, with nothing to save until something changes', async () => {
    page();
    await waitFor(() => expect(folders().value).toBe('~/work\n~/code'));
    expect(screen.getByText('Looking in: ~/work')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    expect(saveState()).toBe('');
  });

  it('a change is marked not saved; Save sends the whole form, says it applies now, and leaves nothing to save', async () => {
    page();
    await waitFor(() => expect(folders().value).toBe('~/work\n~/code'));
    fireEvent.change(folders(), { target: { value: '~/work\n~/side-projects' } });
    expect(saveState()).toBe('Not saved yet');
    fireEvent.click(saveButton());
    await waitFor(() => expect(useToastStore.getState().toast?.message).toBe('Settings saved. They apply now.'));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.roots).toEqual(['~/work', '~/side-projects']);
    expect(saves[0]?.prReview).toEqual(VALUES.prReview);
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(folders().value).toBe('~/work\n~/side-projects');
  });

  it("the server's refusal is shown and the edit is kept; editing again marks it not saved yet", async () => {
    refuseSave = 'No such folder: ~/side-projects';
    page();
    await waitFor(() => expect(folders().value).toBe('~/work\n~/code'));
    fireEvent.change(folders(), { target: { value: '~/side-projects' } });
    fireEvent.click(saveButton());
    expect(await screen.findByText('No such folder: ~/side-projects')).toBeTruthy();
    expect(saveState()).toBe('Not saved');
    expect(folders().value).toBe('~/side-projects');
    fireEvent.change(folders(), { target: { value: '~/work' } });
    expect(saveState()).toBe('Not saved yet');
  });

  it('Undo changes puts back what is saved', async () => {
    page();
    await waitFor(() => expect(folders().value).toBe('~/work\n~/code'));
    fireEvent.change(folders(), { target: { value: '~/elsewhere' } });
    fireEvent.click(screen.getByRole('button', { name: 'Undo changes' }));
    expect(folders().value).toBe('~/work\n~/code');
    expect(saveButton().disabled).toBe(true);
  });

  it('leaving with changes not saved asks first; with none, it does not', async () => {
    page();
    await waitFor(() => expect(folders().value).toBe('~/work\n~/code'));
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      act(() => { window.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    fireEvent.change(folders(), { target: { value: '~/elsewhere' } });
    expect(leave()).toBe(true);
  });
});
