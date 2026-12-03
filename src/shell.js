/** Quote a value for a POSIX shell when it contains anything beyond safe characters. */
export function shellQuote(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Single-quote a value even when it looks safe: zsh expands a bare word starting with "=" into a command path. */
export function shellQuoteAlways(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A task's text reaches the agent through its window's environment, not the typed line (see task-session.js):
 * this names the variable, and the word a command line reads it with, in double quotes so it stays one argument.
 */
export const PROMPT_VAR = 'SWITCHYARD_PROMPT';
export const PROMPT_WORD = `"$${PROMPT_VAR}"`;
