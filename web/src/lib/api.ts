/* switchyard's JSON API: every answer is { success, data } or { success: false, error }. */

import type { ActionBody, ActionPath } from '../../../shared/actions.ts';
import type { ActionResult } from './action-results';

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!body?.success) throw new ApiError(body?.error ?? `HTTP ${res.status}`, res.status);
  return body.data as T;
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  return unwrap<T>(await fetch(url, { signal, cache: 'no-store' }));
}

/**
 * Run one of switchyard's actions. The body's type comes from the action's schema (shared/actions.ts), the one the
 * server checks it against, so a page sending the wrong shape fails the type check; the answer's from ActionResults.
 */
export async function post<P extends ActionPath>(url: P, body: ActionBody<P>): Promise<ActionResult<P>> {
  return unwrap<ActionResult<P>>(await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}
