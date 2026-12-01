/*
 * A Map that forgets what nobody has asked for in `idleMs`. For caches keyed
 * by things that come and go (a transcript, a PR): what's in use stays, and
 * what isn't any more (a deleted session, a merged PR) is dropped, so the map
 * holds what's being used rather than everything ever seen.
 *
 * Getting or setting an entry counts as using it. The forgetting is done as
 * the map is used, at most once every `idleMs`, not on a timer.
 */
export function createIdleMap({ idleMs, now = Date.now }) {
  // key -> { value, usedAt }
  const entries = new Map();
  let sweptAt = now();

  function forgetIdle(time) {
    if (time - sweptAt < idleMs) return;
    sweptAt = time;
    for (const [key, entry] of entries) if (time - entry.usedAt >= idleMs) entries.delete(key);
  }

  return {
    get(key) {
      const time = now();
      forgetIdle(time);
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.set(key, { value: entry.value, usedAt: time });
      return entry.value;
    },
    set(key, value) {
      const time = now();
      forgetIdle(time);
      entries.set(key, { value, usedAt: time });
    },
    has: (key) => entries.has(key),
    delete: (key) => entries.delete(key),
    get size() {
      return entries.size;
    },
  };
}
