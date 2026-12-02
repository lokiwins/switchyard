import { useState, type ReactNode } from 'react';
import { post } from '../lib/api';
import { announceChange } from '../lib/changes';
import type { Capabilities, Transcript } from '../lib/types';
import { toast } from '../stores/toast';
import { LiveTime } from './LiveTime';
import { Menu, MenuItem, MenuLabel, menuMetaClass, MenuTitle } from './Menu';

/*
 * "Open ▾" for a worktree: a plain shell, a new Claude session, or one of the folder's recent sessions resumed;
 * in a new tab of the switchyard tmux session when tmux is installed (so Jump and the live terminal reach it),
 * otherwise of the terminal app.
 */

export interface RecentSession { sessionId: string; updatedAt?: number; resumeCommand: string; transcript?: Transcript }

const sessionLabel = (s: RecentSession) => s.transcript?.title ?? s.transcript?.agentName ?? s.transcript?.lastPrompt ?? s.sessionId.slice(0, 8);
/** Where Open ▾ and Resume open a session: a tab of the switchyard tmux session, or of the terminal app. */
export const resumeWhere = (caps: Capabilities): string => (caps.tmux ? 'a new tab of the switchyard tmux session' : `a new ${caps.terminal} tab`);
const placeOf = (result: { window?: string; host?: string }): string => (result.window ? `tmux window ${result.window}` : result.host ?? 'a new tab');
export const resumedMessage = (result: { window?: string; host?: string }): string => `Resuming in ${placeOf(result)}`;
const openedMessage = (result: { window?: string; host?: string }): string => `Opened in ${placeOf(result)}`;

function Choice({ path, body, title, onDone, children }: { path: string; body: { launch: string } | { sessionId: string }; title?: string; onDone: () => void; children: ReactNode }) {
  const open = async () => {
    onDone();
    try {
      const result = await post('/api/terminal/open', { path, ...body });
      if (result.window) {
        toast('sessionId' in body ? resumedMessage(result) : openedMessage(result));
        void announceChange();
      }
    } catch (error) {
      toast((error as Error).message);
    }
  };
  return <MenuItem title={title} onClick={open}>{children}</MenuItem>;
}

export function OpenMenu({ path, sessions, caps }: { path: string; sessions: RecentSession[]; caps: Capabilities | undefined }) {
  const [open, setOpen] = useState(false);
  if (!caps?.terminal) return null;
  const done = () => setOpen(false);
  return (
    <Menu label="Open ▾" title={`Open this folder in ${resumeWhere(caps)}`} open={open} onOpenChange={setOpen}>
      <Choice path={path} body={{ launch: 'shell' }} title={`A shell in this folder, in ${resumeWhere(caps)}`} onDone={done}>Shell</Choice>
      <Choice path={path} body={{ launch: 'claude' }} title={`Start claude in this folder, in ${resumeWhere(caps)}`} onDone={done}>New Claude session</Choice>
      {sessions.length > 0 && <MenuLabel>Resume</MenuLabel>}
      {sessions.map((session) => (
        <Choice key={session.sessionId} path={path} body={{ sessionId: session.sessionId }} onDone={done}
          title={caps.tmux ? `Resume in ${resumeWhere(caps)}` : session.transcript?.lastPrompt ?? undefined}>
          <MenuTitle>{sessionLabel(session)}</MenuTitle>
          <LiveTime since={session.updatedAt} className={menuMetaClass} />
        </Choice>
      ))}
    </Menu>
  );
}
