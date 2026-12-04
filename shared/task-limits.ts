/*
 * How much a task can say: its notes, as kept and edited, and the whole of what the agent is told when it
 * starts (title, notes, links and, for a lead, how to lead), which goes in its tmux window's environment.
 */

export const MAX_NOTES_CHARS = 10_000;

// tmux refuses a command over about 16 KB ("command too long"), and the task rides on new-window's; this leaves
// room for the rest of that command (the folder, the window's name) and fits any notes plus a lead's own text.
export const MAX_PROMPT_BYTES = 12_000;

/** Whether `text` fits in a window's environment: counted in UTF-8 bytes, as tmux counts it. */
export const fitsPrompt = (text: string): boolean => new TextEncoder().encode(text).length <= MAX_PROMPT_BYTES;
