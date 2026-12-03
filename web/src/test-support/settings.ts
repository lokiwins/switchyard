/** Saved settings as the server sends them: every section, a value in each. Test code only. */
export const VALUES = {
  roots: ['~/work', '~/code'],
  appearance: { theme: 'signal', mode: 'system', terminal: 'nord' },
  terminal: { app: 'iTerm' },
  editor: { urlScheme: 'cursor' },
  agents: { parkedAfterHours: 24, endedHistoryDays: 7, interruptedAttentionDays: 3, maxRunning: 6, stuckAfterMinutes: 30, contextAlertTokens: 150000 },
  github: { copilotReviewer: 'copilot-pull-request-reviewer[bot]', issueRepos: ['acme/storefront'] },
  git: { longLivedBranches: ['main', 'release/*'] },
  ci: { holdPatterns: ['\\bhold\\b'], stripPrefixes: ['ci/circleci: '] },
  tasks: { autoDeleteDone: true, deleteDoneAfterDays: 14 },
  workers: { permissionMode: 'acceptEdits', allowedTools: ['Bash(npm test)', 'Edit'], promptsTo: 'lead' },
  leads: { pydanticAiModel: 'lmstudio:qwen3.5-9b', serverUrl: '' },
  providers: { default: 'claude', claude: { enabled: true, program: 'claude', options: '' } },
  checks: { commands: 'billing-api:\n  test: npm test', timeoutMinutes: 10 },
  prReview: { instructions: 'Review {{pr.url}}.\n\n### Output\n- **Verdict:** `Approve` or not' },
};
