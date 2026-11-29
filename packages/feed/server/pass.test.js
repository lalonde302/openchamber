import { describe, expect, it } from 'vitest';

import { createFeedPassStore, FeedCursorError, FEED_PAGE_SIZE } from './pass.js';

const cards = (prefix, count) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}` }));

const store = ({ ids = ['pass-1', 'pass-2', 'pass-3'], clock = { value: 1_000 } } = {}) => {
  let built = 0;
  const passes = createFeedPassStore({
    now: () => clock.value,
    createId: () => ids.shift(),
  });
  const buildCards = () => {
    built += 1;
    return cards(`batch-${built}`, 10);
  };
  return { passes, buildCards, built: () => built, clock };
};

describe('feed passes', () => {
  it('serves a page and continues from the cursor', async () => {
    const { passes } = store();
    const first = await passes.page({ buildCards: () => cards('a', 10) });
    expect(first.cards).toHaveLength(FEED_PAGE_SIZE);
    expect(first.reset).toBe(true);
    expect(first.nextCursor).toBeTruthy();

    const second = await passes.page({ cursor: first.nextCursor, buildCards: () => cards('b', 10) });
    expect(second.cards.map((card) => card.id)).toEqual(['a-8', 'a-9']);
    expect(second.reset).toBe(false);
    expect(second.nextCursor).toBeTruthy();
  });

  it('refuses a cursor it cannot read', async () => {
    const { passes } = store();
    await expect(passes.page({ cursor: 'not-a-cursor', buildCards: () => [] }))
      .rejects.toBeInstanceOf(FeedCursorError);
  });

  it('starts a new pass when the old one expires', async () => {
    const { passes, buildCards, built, clock } = store();
    const first = await passes.page({ buildCards });
    clock.value += 31 * 60 * 1000;
    const next = await passes.page({ cursor: first.nextCursor, buildCards });
    expect(next.reset).toBe(true);
    expect(next.cards[0].id).toBe('batch-2-0');
    expect(built()).toBe(2);
  });

  it('starts a new pass after the last page', async () => {
    const { passes } = store({ ids: ['pass-1', 'pass-2'] });
    const first = await passes.page({ buildCards: () => cards('a', 2) });
    const second = await passes.page({ cursor: first.nextCursor, buildCards: () => cards('b', 2) });
    expect(second.reset).toBe(true);
    expect(second.cards.map((card) => card.id)).toEqual(['b-0', 'b-1']);
  });

  it('registers a whole list for the flows that place a card in view', async () => {
    const { passes, buildCards, built } = store({ ids: ['pass-1'] });
    const full = await passes.full({ buildCards });
    expect(full.cards).toHaveLength(10);
    expect(full.nextCursor).toBeTruthy();
    expect(built()).toBe(1);
  });
});
