import { log } from './log.js';

/*
 * Telling a Claude lead about its workers without its asking: when one needs
 * the user, finishes its turn, seems stuck, loses its session or is closed,
 * switchyard types one short note into the lead's session, as a reply from
 * you would be (queued while the lead is busy). A lead in wait_for_workers
 * isn't typed to, as the wait answers it; nor is one showing a prompt itself,
 * until it isn't. A lead run from outside has no session here, and asks.
 */

// What a worker can come to that its lead should hear of, and how it's put.
const NEWS = {
  'needs you': 'needs the user (a prompt in its session; you can\'t answer it)',
  idle: 'finished its turn',
  stuck: 'seems stuck',
  'no session': 'has no session',
  done: 'is done',
  dropped: 'was dropped',
};

/** What the worker's news says: for a permission prompt, what it asks and who may answer it. */
function newsOf(w) {
  const { asks } = w;
  if (w.state !== 'needs you' || !asks) return NEWS[w.state];
  return asks.leadMayAnswer
    ? `asks to use ${asks.tool}: ${asks.summary}; answer it with answer_worker (or the user may)`
    : `asks the user to use ${asks.tool}: ${asks.summary} (Settings › Workers leaves it to them)`;
}

/** What's remembered of a worker between looks: its state, and what its permission prompt asks, if it waits on one. */
const keyOf = (w) => (w.asks ? `${w.state}:${w.asks.tool}:${w.asks.summary}` : w.state);

/** The note for these workers: one line, each worker by id and title. */
export function noteFor(workers) {
  const lines = workers.map((w) => `${w.id} (${w.title}) ${newsOf(w)}.`);
  return `switchyard, on your workers: ${lines.join(' ')} worker_status tells you more.`;
}

/**
 * @param {{ taskHub: { list }, leadTools: { peek, told, waiting }, replyToSession: (body: { sessionId: string, text: string }) => Promise<unknown>,
 *   watchChanges: (listener: () => void) => () => void, debounceMs?: number, onError?: (error: unknown) => void }} deps
 *   `watchChanges` calls its listener whenever a session or task may have changed (see agent-feed.js).
 */
export function createLeadNotes({
  taskHub, leadTools, replyToSession, watchChanges, debounceMs = 1000,
  onError = (error) => log.warn('telling a lead about its workers', error),
}) {
  // Each lead's workers' states when last looked at: a worker is news when it comes to one of NEWS from another.
  /** @type {Map<string, Map<string, string>>} */
  const lastSeen = new Map();
  /** @type {Promise<void> | null} */
  let queued = null;
  let last = Promise.resolve();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let stuckTimer;
  let unwatch = () => {};

  /**
   * Whether worker `w` is news: in a state (or asking something) it wasn't, that the lead hasn't been told; on first
   * sight, only needing the user. A prompt can reach switchyard after its session turned "needs you": that's news too.
   */
  function isNews(w, before, told) {
    if (!(w.state in NEWS)) return false;
    const was = before?.get(w.id);
    if (was === undefined) return w.state === 'needs you';
    if (was === keyOf(w)) return false;
    // A wait told the lead this state already; only what a prompt asks would be new.
    return !(told.get(w.id) === w.state && !w.asks);
  }

  /** Look at one lead; type a note if there's news. Resolves to when its next worker may count as stuck. */
  async function look(leadId) {
    const { session, workers, nextStuckAt, told } = await leadTools.peek(leadId);
    const before = lastSeen.get(leadId);
    const now = new Map(workers.map((w) => [w.id, keyOf(w)]));
    // Showing a prompt itself: hold the news until it isn't. Workers seen for the first time still count as seen,
    // but one needing the user, which is news even then.
    if (session?.needsYou) {
      const held = new Map(before ?? []);
      for (const w of workers) if (!held.has(w.id) && w.state !== 'needs you') held.set(w.id, keyOf(w));
      lastSeen.set(leadId, held);
      return nextStuckAt;
    }
    const news = session && !leadTools.waiting(leadId) ? workers.filter((w) => isNews(w, before, told)) : [];
    if (news.length > 0) {
      try {
        await replyToSession({ sessionId: session.sessionId, text: noteFor(news) });
        leadTools.told(leadId, news);
      } catch (error) {
        onError(error);
        // Not told: keep what was seen of them, so the next look finds them news again.
        for (const w of news) now.set(w.id, before?.get(w.id) ?? 'unknown');
      }
    }
    lastSeen.set(leadId, now);
    return nextStuckAt;
  }

  /** Look at every open lead with workers; then wake again when the soonest working worker would count as stuck. */
  async function run() {
    const tasks = await taskHub.list();
    const leads = tasks.filter((t) => !t.parentId && !t.closedAs && tasks.some((w) => w.parentId === t.id));
    const stuckAts = [];
    for (const lead of leads) {
      try {
        const at = await look(lead.id);
        if (at) stuckAts.push(at);
      } catch (error) {
        onError(error);
      }
    }
    for (const id of lastSeen.keys()) if (!leads.some((l) => l.id === id)) lastSeen.delete(id);
    clearTimeout(stuckTimer);
    stuckTimer = undefined;
    if (stuckAts.length > 0) {
      stuckTimer = setTimeout(schedule, Math.max(0, Math.min(...stuckAts) - Date.now()));
      stuckTimer.unref?.();
    }
  }

  /** One look after a burst of changes settles, never two at once. */
  function schedule() {
    if (queued) return queued;
    // Not unref'd: it's a second at most, and a look waited on must run.
    queued = new Promise((resolve) => { setTimeout(resolve, debounceMs); }).then(() => {
      queued = null;
      last = last.then(run).catch(onError);
      return last;
    });
    return queued;
  }

  return {
    run,
    start() {
      unwatch = watchChanges(() => { schedule(); });
      schedule();
    },
    stop() {
      unwatch();
      clearTimeout(stuckTimer);
    },
    /** Resolves once the look asked for, if any, has run. */
    async settled() {
      await queued;
      await last;
    },
  };
}
