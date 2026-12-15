import { CopyButton } from '../../components/CopyButton';
import { shellQuote, shortPath, tmuxPlace } from '../../lib/paths';
import { answerElsewhere, failedTurnHint, sessionDetail, sessionDot, sessionLabel, sessionTitle, twinNote } from '../../lib/session-text';
import type { ReactNode } from 'react';
import type { Approval, LiveSession, Worktree } from '../../lib/types';
import { TerminalButton } from '../terminal/TerminalButton';
import { AnswerMenu, PlanButton } from './controls/answer';
import { ApprovalButtons, approvalDetail } from './controls/approvals';
import { ReplyMenu } from './controls/reply';
import { TaskFromWork } from '../panes/TaskFromWork';
import { EndMenu, GraphLink, JumpButton, StopButton } from './controls/session';
import { SessionRow, StatusBadge, TrackerLink, WhereLabel } from './Row';
import { useAgentsUi } from './store';
import { TeamList } from './TeamList';

function tone(session: LiveSession) {
  if (session.status === 'busy') return 'green';
  return session.status === 'idle' && !session.parked ? 'amber' : '';
}

/**
 * A running session's row. Its props are the parts of the page's data it
 * shows, each kept the same object while unchanged, so an update that
 * doesn't touch this session doesn't draw it again.
 */
export function LiveRow({ session, repoName, worktree, approvals, workers = null, twin = false }: {
  session: LiveSession;
  repoName: string | null;
  worktree: Worktree | null;
  approvals: Approval[];
  /** The rows of the sessions working on this one's subtasks (a lead's workers), to show under it. */
  workers?: ReactNode;
  /** Another running session has the same title: say where this one runs and when it started, to tell them apart. */
  twin?: boolean;
}) {
  const detailOpen = useAgentsUi((s) => Boolean(s.openDetails[session.sessionId]));
  const toggleDetail = useAgentsUi((s) => s.toggleDetail);
  const host = session.host;
  const pr = worktree?.pr;
  return (
    <SessionRow
      tone={session.parked ? 'parked' : null}
      badge={<StatusBadge tone={tone(session)} dot={sessionDot(session)} label={sessionLabel(session)} hint={failedTurnHint(session) ?? undefined} />}
      title={twin ? `${sessionTitle(session)} (${twinNote(session)})` : sessionTitle(session)}
      titleHint={[session.cwd, host && `running in ${host.kind === 'tmux' ? `tmux window ${tmuxPlace(host)}` : host.label}`].filter(Boolean).join(' · ')}
      where={<WhereLabel repoName={repoName} branch={worktree?.branch ?? session.transcript?.gitBranch} path={shortPath(session.cwd)} />}
      detail={approvals.length > 0 ? approvalDetail(approvals) : sessionDetail(session)}
      note={session.folderGone ? `Its folder ${shortPath(session.cwd)} was deleted: end it, and resume it elsewhere if it's still wanted` : answerElsewhere(session, approvals)}
      alertsFor={session}
      detailOpen={detailOpen}
      onDetailToggle={() => toggleDetail(session.sessionId)}
      since={session.statusUpdatedAt}
      timeHint={`${sessionLabel(session)} since ${new Date(session.statusUpdatedAt).toLocaleString()}`}
      nested={(session.team?.members.length ?? 0) > 0 ? <><TeamList lead={sessionTitle(session)} team={session.team} />{workers}</> : workers}
      actions={(
        <>
          <ApprovalButtons approvals={approvals} session={session} />
          <PlanButton session={session} approvals={approvals} />
          <AnswerMenu session={session} approvals={approvals} />
          <ReplyMenu session={session} />
          <StopButton session={session} />
          <TrackerLink task={worktree?.task} />
          {pr && <a href={pr.url} target="_blank" rel="noopener" className="text-xs leading-xs">{`#${pr.number}`}</a>}
          <TerminalButton session={session} />
          <JumpButton session={session} />
          <TaskFromWork from={{ sessionId: session.sessionId }} hubTask={session.hubTask} />
          <GraphLink sessionId={session.sessionId} />
          <EndMenu session={session} />
          <CopyButton label="cd" text={`cd ${shellQuote(session.cwd)}`} />
        </>
      )}
    />
  );
}
