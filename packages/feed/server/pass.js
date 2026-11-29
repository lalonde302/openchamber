// One feed pass is an ordered snapshot of the pool. A cursor names the pass and
// the offset the reader reached, so the surface can ask for the next page
// without rebuilding the order it already showed. A pass is memory-only: it is
// a short-lived reading of the stores, not another source of truth.

import { randomUUID } from 'node:crypto';

import { asNonEmptyString } from './guards.js';

/** A page is one screenful of cards: enough to scroll through, small enough to fetch. */
export const FEED_PAGE_SIZE = 8;

const CURSOR_VERSION = 1;
const PASS_TTL_MS = 30 * 60 * 1000;
const MAX_PASSES = 32;

/** A cursor the server cannot read is a client bug, not an expired pass. */
export class FeedCursorError extends Error {
  constructor() {
    super('the feed cursor is invalid');
    this.name = 'FeedCursorError';
    this.statusCode = 400;
    this.code = 'feed-invalid-cursor';
  }
}

const encodeCursor = ({ passId, offset }) => Buffer
  .from(JSON.stringify({ v: CURSOR_VERSION, p: passId, o: offset }))
  .toString('base64url');

const decodeCursor = (raw) => {
  const cursor = asNonEmptyString(raw);
  if (!cursor) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const passId = asNonEmptyString(parsed?.p);
  if (!passId
    || parsed?.v !== CURSOR_VERSION
    || !Number.isSafeInteger(parsed?.o)
    || parsed.o < 0) {
    return null;
  }
  return { passId, offset: parsed.o };
};

const nextCursorFor = (pass) => {
  if (pass.cards.length === 0) return null;
  return encodeCursor({ passId: pass.id, offset: pass.cards.length });
};

const pageFrom = (pass, offset, reset) => {
  const cards = pass.cards.slice(offset, offset + FEED_PAGE_SIZE);
  return {
    cards,
    // The cursor after the last card starts the next pass. A finite feed would
    // return null here; the pool is still one pass wide, so the next reading
    // begins where this one ends.
    nextCursor: offset + FEED_PAGE_SIZE < pass.cards.length
      ? encodeCursor({ passId: pass.id, offset: offset + FEED_PAGE_SIZE })
      : nextCursorFor(pass),
    reset,
  };
};

/**
 * The pass cache. It is bounded by age and count because a pass is only useful
 * while a reader is scrolling through it. `buildCards` composes and orders the
 * pool for a new pass; the cache never composes on its own.
 */
export function createFeedPassStore({ now = () => Date.now(), createId = () => randomUUID() } = {}) {
  const passes = new Map();

  const prune = () => {
    const cutoff = now() - PASS_TTL_MS;
    for (const [id, pass] of passes) {
      if (pass.createdAt <= cutoff) passes.delete(id);
    }
    while (passes.size > MAX_PASSES) {
      const oldest = passes.keys().next().value;
      if (oldest === undefined) break;
      passes.delete(oldest);
    }
  };

  const remember = (id, cards) => {
    const pass = { id, cards: Array.isArray(cards) ? cards : [], createdAt: now() };
    passes.set(pass.id, pass);
    return pass;
  };

  const startNew = async ({ buildCards, reset }) => {
    const id = createId();
    const cards = await buildCards();
    const pass = remember(id, cards);
    return pageFrom(pass, 0, reset);
  };

  /**
   * The page a cursor names. A missing or expired pass starts a new one and
   * says so with `reset`; a malformed cursor is refused instead of guessed at.
   */
  const page = async ({ cursor, buildCards } = {}) => {
    prune();
    const raw = asNonEmptyString(cursor);
    if (raw) {
      const decoded = decodeCursor(raw);
      if (!decoded) throw new FeedCursorError();
      const pass = passes.get(decoded.passId);
      if (pass && decoded.offset < pass.cards.length) {
        return pageFrom(pass, decoded.offset, false);
      }
      return startNew({ buildCards, reset: true });
    }
    return startNew({ buildCards, reset: true });
  };

  /**
   * Registers a list that was already composed and ordered, as the create,
   * suggestion, and answer flows do. The whole list is returned because those
   * flows place a card in the reader's current view; the cursor continues from
   * the end of that list.
   */
  const full = async ({ buildCards } = {}) => {
    prune();
    const id = createId();
    const cards = await buildCards();
    const pass = remember(id, cards);
    return { cards: pass.cards, nextCursor: nextCursorFor(pass) };
  };

  /** Drop cached readings so the next request composes the pool again. */
  const invalidate = () => {
    passes.clear();
  };

  return { page, full, invalidate };
}
