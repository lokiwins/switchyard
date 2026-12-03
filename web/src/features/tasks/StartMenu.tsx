import { useState, type FormEvent } from 'react';
import { Menu, MenuHint, MenuActions } from '../../components/Menu';
import { readPref, writePref } from '../../lib/prefs';
import { parentWorkFor } from './logic';
import type { Lead, ShownTask } from './types';
import { Button } from '../../components/Button';
import { CheckField, Field, fieldSelectClass, formClass } from '../../components/Field';

/*
 * Start ▾: pick the repo, then Start: the agent on the task in a new
 * worktree, in the switchyard tmux session. A subtask offers its parent's
 * repo first, where it starts from the parent's branch (see src/hub-start.js).
 * A top-level task can start as lead, able to start workers on its subtasks:
 * Claude, switchyard's Pydantic AI lead on the model Settings › Leads names
 * (see src/pydantic-lead.js), or Codex (see src/codex-lead.js); or be led from outside: its worktree and a lead config file for an agent you
 * run yourself (any MCP client), and no session.
 */

// The repo you last started a task in, shared with New task on the Agents page.
const REPO_PREF = 'switchyard.newTaskRepo';

const LEAD_CHOICES: { lead: Lead; label: string; text: string }[] = [
  { lead: false, label: 'Just this task', text: ': Claude works on it.' },
  { lead: true, label: 'Start as lead', text: ': Claude can start workers on subtasks of this task with switchyard\'s tools.' },
  { lead: 'pydantic-ai', label: 'Lead with Pydantic AI', text: ': the model in Settings › Leads (local or hosted) leads, with the same tools; its workers are Claude. You talk to it in its window.' },
  { lead: 'codex', label: 'Lead with Codex', text: ': Codex leads, as you have it set up (its model and sign-in), with the same tools; its workers are Claude. You talk to it in its window.' },
  { lead: 'outside', label: 'Lead from outside', text: ': no session starts. The task\'s row shows a config file that gives your own agent switchyard\'s lead tools.' },
];

const WHERE = 'in a new worktree beside the repo, on a branch that names the task, in the switchyard tmux session.';
const START_HINTS: Record<string, string> = {
  false: `Starts Claude on this task ${WHERE}`,
  true: `Starts Claude on this task ${WHERE}`,
  'pydantic-ai': `Starts the Pydantic AI lead on this task ${WHERE}`,
  codex: `Starts Codex as this task's lead ${WHERE}`,
  outside: 'Makes a worktree beside the repo, on a branch that names the task, and starts nothing in it.',
};

export function StartMenu({ task, repos, parent, onStart }: {
  task: ShownTask;
  repos: { name: string; mainPath: string }[];
  parent: ShownTask | null;
  onStart: (repo: string, lead: Lead) => void;
}) {
  const [open, setOpen] = useState(false);
  const sorted = [...repos].sort((a, b) => a.name.localeCompare(b.name));
  const parentWork = parentWorkFor(parent, sorted);
  const parentRepo = parentWork ? sorted.find((r) => r.name === parentWork.repoName)?.mainPath : undefined;
  const remembered = parentRepo ?? readPref(REPO_PREF);
  const [repo, setRepo] = useState(sorted.find((r) => r.mainPath === remembered)?.mainPath ?? sorted[0]?.mainPath ?? '');
  const [lead, setLead] = useState<Lead>(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    writePref(REPO_PREF, repo);
    setOpen(false);
    onStart(repo, lead);
  };
  return (
    <Menu label="Start ▾" title="Start Claude on this task" look={{ size: 'sm' }} roomy width={[340, 420]} panelClass="gap-1.5" focusInput={false} open={open} onOpenChange={setOpen}>
      <form className={formClass} onSubmit={submit}>
        <Field label="Repository">
          <select name="repo" className={fieldSelectClass} required value={repo} onChange={(event) => setRepo(event.target.value)}>
            {sorted.map((r) => <option key={r.mainPath} value={r.mainPath}>{r.name}</option>)}
          </select>
        </Field>
        {parentWork && (
          <MenuHint>In <strong>{parentWork.repoName}</strong> it starts from <code>{parentWork.branch}</code>, its parent&apos;s branch, so its work can be merged back there.</MenuHint>
        )}
        {/* Only a top-level task leads: its workers are its subtasks, one level deep. */}
        {!task.parentId && LEAD_CHOICES.map((choice) => (
          <CheckField key={String(choice.lead)}>
            <input type="radio" name="lead" checked={lead === choice.lead} onChange={() => setLead(choice.lead)} />
            <span><strong>{choice.label}</strong>{choice.text}</span>
          </CheckField>
        ))}
        <MenuActions>
          <MenuHint>{START_HINTS[String(lead)] ?? START_HINTS.false}</MenuHint>
          <Button type="submit" size="sm">Start</Button>
        </MenuActions>
      </form>
    </Menu>
  );
}
