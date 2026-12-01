import { ActionError } from './errors.js';

/*
 * What a failed request answers. An ActionError is a refusal the page should
 * show as it is. Anything else is a fault: logged in full here, while the page
 * is told only that something went wrong, never a path or a command's output.
 */
export const UNEXPECTED = 'Something went wrong in switchyard; the details are in its log';

const logToStderr = (line) => process.stderr.write(`${line}\n`);

/** The status and JSON body for `error`; `label` (the request) heads its log line. */
export function errorReply(error, { label, log = logToStderr }) {
  if (error instanceof ActionError) return { status: error.status, body: { success: false, error: error.message } };
  log(`[switchyard] ${label}: ${error?.stack ?? error}`);
  return { status: 500, body: { success: false, error: UNEXPECTED } };
}
