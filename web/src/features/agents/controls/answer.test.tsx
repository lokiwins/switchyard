import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, LiveSession, ScreenPrompt } from '../../../lib/types';
import { useToastStore } from '../../../stores/toast';
import { AnswerControls, canAnswer, canShow, type AnswerStyle } from './answer';

/*
 * Answering a session's dialog from the page: what's offered, and what each
 * control asks the server to press.
 */

const STYLE: AnswerStyle = { button: '', form: '', input: '', send: '' };
const TMUX = { kind: 'tmux' as const, label: 'tmux', session: 'switchyard', window: 'shop' };

function waiting(prompt: Partial<ScreenPrompt>, extra: Partial<LiveSession> = {}): LiveSession {
  return {
    sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', pid: 1, cwd: '/code/shop', status: 'idle', statusUpdatedAt: 0,
    needsYou: true, host: TMUX, screenPrompt: { question: 'Proceed?', options: [], ...prompt }, ...extra,
  };
}

const YES_NO = [{ number: 1, label: 'Yes' }, { number: 2, label: 'No' }];

let answers: Array<Record<string, unknown>> = [];
let refuse: string | null = null;

beforeEach(() => {
  answers = [];
  refuse = null;
  useToastStore.setState({ toast: null });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    answers.push(body);
    if (refuse) return new Response(JSON.stringify({ success: false, error: refuse }), { status: 409 });
    return new Response(JSON.stringify({ success: true, data: { answered: String(body.label ?? 'next') } }));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const toastShown = () => useToastStore.getState().toast?.message;

describe('which dialogs the page offers', () => {
  const approval = { id: 'a1' } as Approval;

  it('one a waiting session shows, with options, unless the approvals hook already gives it Allow and Deny', () => {
    expect(canShow(waiting({ options: YES_NO }), [])).toBe(true);
    expect(canShow(waiting({ options: YES_NO }), [approval])).toBe(false);
    expect(canShow(waiting({ options: [] }), [])).toBe(false);
    expect(canShow(waiting({ options: YES_NO }, { needsYou: false }), [])).toBe(false);
  });

  it('can answer only where it can press keys: a tmux pane or an iTerm tab, not Terminal', () => {
    expect(canAnswer(waiting({ options: YES_NO }), [])).toBe(true);
    expect(canAnswer(waiting({ options: YES_NO }, { host: { kind: 'terminal', label: 'iTerm', app: 'iTerm' } }), [])).toBe(true);
    expect(canAnswer(waiting({ options: YES_NO }, { host: { kind: 'terminal', label: 'Terminal', app: 'Terminal' } }), [])).toBe(false);
  });
});

describe('answering', () => {
  it('an option presses its number, with the question the page saw so a changed screen is refused, then closes', async () => {
    const onDone = vi.fn();
    render(<AnswerControls session={waiting({ options: YES_NO })} style={STYLE} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: '2. No' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(answers).toEqual([{ sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', question: 'Proceed?', number: 2, label: 'No' }]);
    expect(toastShown()).toBe('Answered: No');
  });

  it('ticking a box leaves the controls open, to tick another', async () => {
    const onDone = vi.fn();
    render(<AnswerControls session={waiting({ options: [{ number: 1, label: 'Tests', checked: false }, { number: 2, label: 'Docs', checked: true }] })} style={STYLE} onDone={onDone} />);
    expect(screen.getByRole('button', { name: '2. ☑ Docs' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '1. ☐ Tests' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(onDone).not.toHaveBeenCalled();
  });

  it('an option that opens a text field sends what you typed, and the draft is cleared', async () => {
    const onDone = vi.fn();
    render(<AnswerControls session={waiting({ options: [{ number: 3, label: 'Type something', takesText: true }] })} style={STYLE} onDone={onDone} />);
    const field = screen.getByRole('textbox', { name: 'Type something' });
    fireEvent.change(field, { target: { value: 'use the staging database' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(answers[0]).toMatchObject({ number: 3, label: 'Type something', text: 'use the staging database', amend: false });
    expect((field as HTMLInputElement).value).toBe('');
  });

  it("a permission prompt's Yes or No can carry an instruction for Claude, as Tab does in the terminal", async () => {
    render(<AnswerControls session={waiting({ options: [{ number: 1, label: 'Yes', amends: true }, { number: 2, label: 'No', amends: true }] })} style={STYLE} onDone={() => {}} />);
    expect(screen.getByRole('button', { name: '1. Yes' })).toBeTruthy();
    const no = screen.getByPlaceholderText('2. No, and tell Claude what to do differently');
    fireEvent.change(no, { target: { value: 'run the tests first' } });
    fireEvent.submit(no.closest('form')!);
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toMatchObject({ number: 2, label: 'No', text: 'run the tests first', amend: true });
  });

  it('a question in parts offers Next until its last tab', async () => {
    const { rerender } = render(<AnswerControls session={waiting({ options: YES_NO, tabs: true, lastTab: false })} style={STYLE} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next →' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toMatchObject({ next: true });
    rerender(<AnswerControls session={waiting({ options: YES_NO, tabs: true, lastTab: true })} style={STYLE} onDone={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Next →' })).toBeNull();
  });

  it("a refusal (the screen moved on) is shown, and the controls stay open to try again", async () => {
    refuse = "Its screen isn't showing that question any more";
    const onDone = vi.fn();
    render(<AnswerControls session={waiting({ options: YES_NO })} style={STYLE} onDone={onDone} />);
    const yes = screen.getByRole('button', { name: '1. Yes' }) as HTMLButtonElement;
    fireEvent.click(yes);
    await waitFor(() => expect(toastShown()).toBe(refuse));
    expect(onDone).not.toHaveBeenCalled();
    await waitFor(() => expect(yes.disabled).toBe(false));
  });
});
