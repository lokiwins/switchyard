import { createIdleMap } from './idle-map.js';
import { log } from './log.js';

// A key nobody has read in this long is forgotten (a merged PR's checks, say); every TTL here is far shorter.
const IDLE_MS = 60 * 60_000;

/**
 * Stale-while-revalidate cache. The first call for a key waits for `load`;
 * afterwards the last good value is returned immediately and refreshed in the
 * background once it is older than `ttlMs`. A key not read for an hour is
 * forgotten, so keys for things that have gone don't pile up.
 */
export function createSwrCache({ now = Date.now } = {}) {
  const entries = createIdleMap({ idleMs: IDLE_MS, now });

  function refresh(key, load) {
    const existing = entries.get(key);
    if (existing?.pending) return existing.pending;

    const pending = load()
      .then((value) => {
        entries.set(key, { value, error: null, loadedAt: now(), pending: null });
        return value;
      })
      .catch((error) => {
        const prev = entries.get(key);
        entries.set(key, { ...prev, error, loadedAt: now(), pending: null });
        if (prev && 'value' in prev) {
          // The last value is kept; the caller never hears of this failure, so it's logged.
          log.warn(`refreshing ${key}`, error);
          return prev.value;
        }
        throw error;
      });

    entries.set(key, { ...existing, pending });
    return pending;
  }

  async function get(key, ttlMs, load, { force = false } = {}) {
    const entry = entries.get(key);
    const hasValue = entry && 'value' in entry;
    if (!hasValue || force) return refresh(key, load);
    if (now() - entry.loadedAt > ttlMs) refresh(key, load).catch(() => {});
    return entry.value;
  }

  /** Load a key afresh: after any load already under way, which may have started before a change. */
  async function reload(key, load) {
    await entries.get(key)?.pending?.catch(() => {});
    return refresh(key, load);
  }

  function lastError(key) {
    return entries.get(key)?.error ?? null;
  }

  /** The last good value for a key, without loading or refreshing it. */
  function peek(key) {
    return entries.get(key)?.value;
  }

  /** Drop a key so the next get reloads it. */
  function invalidate(key) {
    entries.delete(key);
  }

  return { get, reload, peek, lastError, invalidate };
}
