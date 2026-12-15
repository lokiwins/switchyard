import { useState } from 'react';
import { ActionButton } from '../../components/ActionButton';
import { LiveTime } from '../../components/LiveTime';
import { Menu, MenuHint, MenuActions } from '../../components/Menu';
import { Panel } from '../../components/Panel';
import { Pill } from '../../components/Pill';
import { post } from '../../lib/api';
import { shortPath } from '../../lib/paths';
import { sessionLabel, sessionTitle } from '../../lib/session-text';
import type { LiveSession } from '../../lib/types';
import { EndMenu } from '../agents/controls/session';
import { refreshBoard } from './api';
import type { LeftoverFolder } from './types';

/*
 * What's left of worktrees deleted outside switchyard (see src/worktree-leftovers.js): folders git no
 * longer knows, and Claude sessions still running in folders that are gone. git's own entries for folders
 * that are gone are pruned on their own, so they never show here. Nothing here is removed without a click.
 */

const REASONS: Record<LeftoverFolder['reason'], string> = {
  'no-git': 'no .git: git no longer knows it',
  'broken-git': ".git points at a git entry that's gone",
};

const rowClass = 'flex flex-wrap items-center gap-1.5 py-1.5 px-2 rounded-sm hover:bg-hover';

function TrashMenu({ folder }: { folder: LeftoverFolder }) {
  const [open, setOpen] = useState(false);
  return (
    <Menu label="Move to Trash ▾" title="Move this folder to the Trash" look={{ variant: 'secondary', size: 'sm' }} roomy width={[300, 380]} panelClass="gap-1.5" open={open} onOpenChange={setOpen}>
      <div className="w-[min(340px,80vw)] text-xs">
        <MenuHint className="mb-2">
          git can&apos;t say what in it is uncommitted, so look first if it might hold work. It goes to the Trash, so you can drag it back out until you empty it.
          Checked again first: it&apos;s still not a worktree, and no Claude session runs in it.
        </MenuHint>
        <MenuActions>
          <ActionButton label="Move to Trash" look={{ variant: 'danger', size: 'sm' }} onDone={() => setOpen(false)}
            perform={async () => {
              await post('/api/worktrees/leftovers/trash', { path: folder.path });
              void refreshBoard().catch(() => {});
              return `Moved ${shortPath(folder.path)} to the Trash`;
            }} />
        </MenuActions>
      </div>
    </Menu>
  );
}

function FolderRow({ folder }: { folder: LeftoverFolder }) {
  return (
    <li className={rowClass}>
      <span className="font-mono text-xs" title={folder.path}>{shortPath(folder.path)}</span>
      <Pill tone="amber" title={REASONS[folder.reason]}>not a worktree</Pill>
      <span className="text-xs leading-xs text-gray-500">{`named like ${folder.repo}'s worktrees · ${REASONS[folder.reason]}`}</span>
      {folder.modifiedAt && <LiveTime since={folder.modifiedAt} prefix="changed " className="text-xs leading-xs text-gray-500" />}
      <span className="ml-auto"><TrashMenu folder={folder} /></span>
    </li>
  );
}

function SessionRow({ session }: { session: LiveSession }) {
  return (
    <li className={rowClass}>
      <span title={session.cwd}>{sessionTitle(session)}</span>
      <Pill tone="red" title={`${session.cwd} is gone`}>folder deleted</Pill>
      <span className="font-mono text-xs text-gray-500">{shortPath(session.cwd)}</span>
      <span className="text-xs leading-xs text-gray-500">{sessionLabel(session)}</span>
      <span className="ml-auto"><EndMenu session={session} /></span>
    </li>
  );
}

export function Leftovers({ folders, sessions }: { folders: LeftoverFolder[]; sessions: LiveSession[] }) {
  return (
    <Panel id="leftovers-title" panelId="leftovers-panel" title="Left over from deleted worktrees" hidden={folders.length === 0 && sessions.length === 0}>
      <ul id="leftovers" className="list-none m-0 p-0 grid gap-0.5">
        {sessions.map((session) => <SessionRow key={session.sessionId} session={session} />)}
        {folders.map((folder) => <FolderRow key={folder.path} folder={folder} />)}
      </ul>
    </Panel>
  );
}
