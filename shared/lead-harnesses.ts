/*
 * The leads switchyard runs itself besides Claude (Start ▾ › Lead with …), by
 * the id a start request names them with, and what the page calls them: a
 * model Pydantic AI runs (see src/pydantic-lead.js), or Codex (see
 * src/codex-lead.js). Neither has a session switchyard can read; each runs in
 * its task's window, tagged with the task (see src/lead-windows.js).
 */
export const LEAD_HARNESSES = Object.freeze({ 'pydantic-ai': 'Pydantic AI', codex: 'Codex' });

export type LeadHarness = keyof typeof LEAD_HARNESSES;

export const LEAD_HARNESS_IDS = Object.keys(LEAD_HARNESSES) as [LeadHarness, ...LeadHarness[]];

export const isLeadHarness = (value: unknown): value is LeadHarness => typeof value === 'string' && Object.hasOwn(LEAD_HARNESSES, value);
