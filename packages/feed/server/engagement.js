// How the feed is used, for choosing what comes next: how long each card held
// the screen and what the user did with it. Stored beside the other server
// stores on this machine; nothing here is sent anywhere.

import fs from 'node:fs/promises';
import path from 'node:path';

import { asNonEmptyString, isPlainObject } from './guards.js';

const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 2000;
const MAX_EVENT_DWELL_MS = 30 * 60 * 1000;
const KINDS = new Set(['view', 'open', 'comment', 'skip']);

const emptyState = () => ({ version: 1, sessions: {} });

const readCount = (value) => {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? count : 0;
};

const normalizeEntry = (entry) => ({
  views: readCount(entry?.views),
  dwellMs: readCount(entry?.dwellMs),
  opens: readCount(entry?.opens),
  comments: readCount(entry?.comments),
  skips: readCount(entry?.skips),
  lastAt: readCount(entry?.lastAt),
});

export const createEngagementStore = ({ dataDir, now = () => Date.now() }) => {
  const filePath = path.join(dataDir, 'feed-engagement.json');
  let state = null;
  let writeChain = Promise.resolve();

  const load = async () => {
    if (state) return state;
    let parsed = null;
    try {
      parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
      parsed = null;
    }
    state = isPlainObject(parsed) && isPlainObject(parsed.sessions) ? parsed : emptyState();
    for (const [sessionId, entry] of Object.entries(state.sessions)) {
      state.sessions[sessionId] = normalizeEntry(entry);
    }
    return state;
  };

  /** Forget sessions nobody touched in two months, and keep the store bounded. */
  const prune = (current) => {
    const cutoff = now() - MAX_AGE_MS;
    const kept = Object.entries(current.sessions)
      .filter(([, entry]) => entry.lastAt >= cutoff)
      .sort((left, right) => right[1].lastAt - left[1].lastAt)
      .slice(0, MAX_SESSIONS);
    const next = emptyState();
    for (const [sessionId, entry] of kept) next.sessions[sessionId] = entry;
    return next;
  };

  const persist = async (next) => {
    writeChain = writeChain.then(async () => {
      try {
        await fs.writeFile(filePath, `${JSON.stringify(next)}\n`, 'utf8');
      } catch {
        // Ranking is best effort: losing a batch costs a little relevance, and
        // the next one rewrites the file anyway.
      }
    });
    await writeChain;
  };

  return {
    filePath,
    async read() {
      return (await load()).sessions;
    },
    async record(events) {
      const current = await load();
      const stamped = now();
      let touched = false;
      for (const event of Array.isArray(events) ? events : []) {
        const sessionId = asNonEmptyString(event?.sessionId);
        const kind = asNonEmptyString(event?.kind);
        if (!sessionId || !kind || !KINDS.has(kind)) continue;
        const entry = current.sessions[sessionId] ?? normalizeEntry(null);
        const dwell = Math.min(readCount(event?.dwellMs), MAX_EVENT_DWELL_MS);
        if (kind === 'view' || kind === 'skip') {
          entry.views += 1;
          entry.dwellMs += dwell;
        }
        if (kind === 'skip') entry.skips += 1;
        if (kind === 'open') entry.opens += 1;
        if (kind === 'comment') entry.comments += 1;
        entry.lastAt = stamped;
        current.sessions[sessionId] = entry;
        touched = true;
      }
      if (touched) {
        state = prune(current);
        await persist(state);
      }
      return { recorded: touched };
    },
  };
};
