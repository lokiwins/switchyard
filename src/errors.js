/** An expected failure of a user action, carrying the HTTP status to report. */
export class ActionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** What went wrong, in words: an Error's message, or whatever else was thrown, as text. */
export const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** A system error's code ('ENOENT', 'EACCES'…), or undefined for anything else thrown. */
export const codeOf = (error) => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined);
