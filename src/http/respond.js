import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP, newStyleNonce, withStyleNonce } from '../csp.js';
import { themeBootScript } from '../theme-boot.js';
import { codeOf } from '../errors.js';

// How every answer is sent: JSON, a page or asset built from web/, the theme boot script; all with the security headers.

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_DIR = join(APP_DIR, 'public');
const DIST_DIR = join(APP_DIR, 'dist');

// A built asset's name changes with its content, so a browser can keep it for good.
const IMMUTABLE = 'public, max-age=31536000, immutable';

export const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};

export function sendJson(res, status, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** A refusal (an ActionError), sent as it is for the page to show. */
export const sendActionError = (res, error) => sendJson(res, error.status, { success: false, error: error.message });

/**
 * A 200 with its JSON body, or a 304 with none; both with the version headers.
 * @param {import('node:http').ServerResponse} res
 * @param {{ status: number, headers: Record<string, string>, body?: string }} answer
 */
export function sendConditional(res, { status, headers, body }) {
  const contentType = body === undefined ? {} : { 'Content-Type': 'application/json' };
  res.writeHead(status, { ...SECURITY_HEADERS, ...contentType, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

/** The theme boot script, with the appearance saved in Settings as its default (see theme-boot.js). */
export async function sendThemeBoot(res, settingsService) {
  const source = await readFile(join(PUBLIC_DIR, 'theme-boot.js'), 'utf8');
  const { appearance } = settingsService.view().values;
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': CONTENT_TYPES['.js'], 'Cache-Control': 'no-store' });
  res.end(themeBootScript(source, appearance));
}

/**
 * A page built from web/, or one of its assets. A built page hosts the live terminal, so it gets a
 * style nonce (see csp.js). Without a build there's nothing to send but how to make one.
 */
export async function sendBuilt(res, { file, page }) {
  let body;
  try {
    body = await readFile(join(DIST_DIR, file));
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    if (!page) return sendJson(res, 404, { success: false, error: 'Not found' });
    res.writeHead(503, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end("switchyard's pages aren't built yet. Run `npm run build` in the switchyard folder, then reload.\n");
  }
  if (!page) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': CONTENT_TYPES[extname(file)], 'Cache-Control': IMMUTABLE });
    return res.end(body);
  }
  const { csp, body: html } = withStyleNonce(body.toString('utf8'), newStyleNonce());
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Security-Policy': csp, 'Content-Type': CONTENT_TYPES['.html'], 'Cache-Control': 'no-cache' });
  return res.end(html);
}

export const SSE_HEADERS = { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' };
