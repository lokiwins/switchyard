import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../lib/query';
import { useToastStore } from '../../stores/toast';
import { TicketCard } from './TicketCard';

/* A linked ticket in the task pane: read from its tracker, its status changed from here, or a link where it can't be read. */

const CLICKUP = 'https://app.clickup.com/t/86b4fx6';
const STATUSES = [{ name: 'to do', color: '#888888' }, { name: 'in progress', color: '#4466ff' }, { name: 'done', color: '#22aa55' }];

let ticket: Record<string, unknown>;
let loadError: string | null = null;
let refuseChange: string | null = null;
let changes: Array<Record<string, unknown>> = [];

beforeEach(() => {
  ticket = { tracker: 'clickup', name: 'Receipts are emailed twice', status: STATUSES[0], statuses: STATUSES, description: 'Seen on **checkout**.' };
  loadError = null;
  refuseChange = null;
  changes = [];
  queryClient.clear();
  useToastStore.setState({ toast: null });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/hub/ticket?')) {
      if (loadError) return new Response(JSON.stringify({ success: false, error: loadError }), { status: 502 });
      return new Response(JSON.stringify({ success: true, data: ticket }));
    }
    const body = JSON.parse(String(init?.body)) as { status: string };
    changes.push(body);
    if (refuseChange) return new Response(JSON.stringify({ success: false, error: refuseChange }), { status: 400 });
    return new Response(JSON.stringify({ success: true, data: { ...ticket, status: STATUSES.find((s) => s.name === body.status) } }));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const card = (link = CLICKUP) => render(<QueryClientProvider client={queryClient}><TicketCard link={link} /></QueryClientProvider>);
const picker = () => screen.getByRole('combobox', { name: 'Status in ClickUp: Receipts are emailed twice' }) as HTMLSelectElement;

describe('a ticket switchyard reads', () => {
  it('shows its title, its description, and its status', async () => {
    card();
    expect(await screen.findByRole('heading', { name: 'Receipts are emailed twice' })).toBeTruthy();
    expect(screen.getByText('checkout').tagName).toBe('STRONG');
    expect(picker().value).toBe('to do');
    expect(screen.getByRole('link', { name: 'Open in ClickUp ↗' }).getAttribute('href')).toBe(CLICKUP);
  });

  it('one with no description says so', async () => {
    ticket.description = null;
    card();
    expect(await screen.findByText('No description.')).toBeTruthy();
  });

  it('choosing a status changes it in the tracker, and the card shows what the tracker now says', async () => {
    card();
    await screen.findByRole('heading', { name: 'Receipts are emailed twice' });
    fireEvent.change(picker(), { target: { value: 'in progress' } });
    await waitFor(() => expect(useToastStore.getState().toast?.message).toBe('ClickUp: Receipts are emailed twice is now in progress'));
    expect(changes).toEqual([{ url: CLICKUP, status: 'in progress' }]);
    expect(picker().value).toBe('in progress');
  });

  it('a change the tracker refuses is shown, and the status goes back to what it is', async () => {
    refuseChange = '"done" is not a status in this list';
    card();
    await screen.findByRole('heading', { name: 'Receipts are emailed twice' });
    fireEvent.change(picker(), { target: { value: 'done' } });
    await waitFor(() => expect(useToastStore.getState().toast?.message).toBe(refuseChange));
    await waitFor(() => expect(picker().value).toBe('to do'));
  });
});

describe('a ticket switchyard does not read', () => {
  it("one from a tracker it doesn't read yet is a link to open", async () => {
    ticket = { supported: false, tracker: 'jira' };
    card('https://acme.atlassian.net/browse/SHOP-31');
    expect(await screen.findByText("switchyard doesn't read Jira yet; open it to see it.")).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it("one that couldn't be read says why", async () => {
    loadError = 'ClickUp is rate limiting requests. Try again in a minute.';
    card();
    expect(await screen.findByText(loadError)).toBeTruthy();
  });
});
