import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDelegatedStore } from './delegated.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const temps = [];

const makeStore = async (clock = { now: NOW }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-feed-delegated-'));
  temps.push(dataDir);
  return { store: createDelegatedStore({ dataDir, now: () => clock.now }), dataDir, clock };
};

afterEach(async () => {
  while (temps.length > 0) {
    await fs.rm(temps.pop(), { recursive: true, force: true });
  }
});

const card = (overrides = {}) => ({
  id: 'delegated-abc',
  fingerprint: 'fp-abc',
  title: 'Event-driven delegator',
  body: 'The feed gains cards written from session signals, standing on their own.',
  directoryLabel: 'openchamber',
  sources: [{ id: 'ses_one', title: 'Ship the feed' }],
  createdAt: NOW,
  updatedAt: NOW,
  lastSignalAt: NOW,
  ...overrides,
});

describe('delegated store', () => {
  it('answers an empty state for a missing file', async () => {
    const { store } = await makeStore();
    await expect(store.read()).resolves.toEqual({ cards: [] });
  });

  it('round-trips a stored card with its sources', async () => {
    const { store } = await makeStore();
    const added = await store.add(card());
    expect(added.ok).toBe(true);
    const read = await store.read();
    expect(read.cards).toHaveLength(1);
    expect(read.cards[0]).toMatchObject({ id: 'delegated-abc', title: 'Event-driven delegator' });
    expect(read.cards[0].sources).toEqual([{ id: 'ses_one', title: 'Ship the feed' }]);
  });

  it('answers the existing card when the same fingerprint stores again', async () => {
    const { store } = await makeStore();
    await store.add(card());
    const again = await store.add(card({ id: 'delegated-other', updatedAt: NOW + 5 }));
    expect(again.ok).toBe(false);
    expect(again.existing.id).toBe('delegated-abc');
    const read = await store.read();
    expect(read.cards).toHaveLength(1);
  });

  it('moves a card forward when a signal reaches it again', async () => {
    const clock = { now: NOW };
    const { store } = await makeStore(clock);
    await store.add(card());
    clock.now = NOW + 5_000;
    const touched = await store.touch('delegated-abc');
    expect(touched.updatedAt).toBe(NOW + 5_000);
    expect(touched.lastSignalAt).toBe(NOW + 5_000);
  });

  it('answers null when a touch names no card it holds', async () => {
    const { store } = await makeStore();
    await expect(store.touch('delegated-missing')).resolves.toBeNull();
  });

  it('drops a card older than thirty days', async () => {
    const clock = { now: NOW };
    const { store } = await makeStore(clock);
    await store.add(card());
    clock.now = NOW + 31 * DAY;
    await expect(store.read()).resolves.toMatchObject({ cards: [] });
  });

  it('keeps only the newest cards when the cap is passed', async () => {
    const clock = { now: NOW };
    const { store } = await makeStore(clock);
    for (let index = 0; index < 25; index += 1) {
      clock.now = NOW + index * 1_000;
      await store.add(card({
        id: `delegated-${index}`,
        fingerprint: `fp-${index}`,
        title: `Card ${index}`,
        createdAt: clock.now,
        updatedAt: clock.now,
        lastSignalAt: clock.now,
      }));
    }
    const read = await store.read();
    expect(read.cards).toHaveLength(20);
    expect(read.cards[0].id).toBe('delegated-24');
  });

  it('recovers from a malformed file', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(path.join(dataDir, 'feed-delegated.json'), '{not json', 'utf8');
    await expect(store.read()).resolves.toEqual({ cards: [] });
  });

  it('keeps the label a writer stamped', async () => {
    const { store } = await makeStore();
    await store.add(card({ id: 'authored-abc', fingerprint: 'fp-authored', labelKey: 'feed.authored.kicker' }));
    const read = await store.read();
    expect(read.cards[0].labelKey).toBe('feed.authored.kicker');
  });

  it('reads a label it does not know as a signal', async () => {
    const { store } = await makeStore();
    await store.add(card({ labelKey: 'feed.made.up.kicker' }));
    const read = await store.read();
    expect(read.cards[0].labelKey).toBe('feed.delegated.kicker');
  });

  it('reads an older record without a label as a signal', async () => {
    const { store, dataDir } = await makeStore();
    const legacy = card();
    await fs.writeFile(
      path.join(dataDir, 'feed-delegated.json'),
      JSON.stringify({ version: 1, cards: [legacy], dismissed: {} }),
      'utf8',
    );
    const read = await store.read();
    expect(read.cards[0].labelKey).toBe('feed.delegated.kicker');
  });

  it('ignores legacy dismissal fingerprints when storing cards', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(
      path.join(dataDir, 'feed-delegated.json'),
      JSON.stringify({ version: 1, cards: [], dismissed: { 'fp-abc': NOW } }),
      'utf8',
    );

    expect((await store.add(card())).ok).toBe(true);
    const read = await store.read();
    expect(read.cards.map((entry) => entry.id)).toEqual(['delegated-abc']);
    expect(read).not.toHaveProperty('dismissed');
  });

  it('surfaces a failed write instead of reporting success', async () => {
    const { dataDir } = await makeStore();
    // The store file's parent is a file, so the write cannot land.
    const store = createDelegatedStore({ dataDir: path.join(dataDir, 'blocker'), now: () => NOW });
    await fs.writeFile(path.join(dataDir, 'blocker'), 'not a directory', 'utf8');
    await expect(store.add(card())).rejects.toThrow();
  });

  it('drops malformed rows instead of failing the read', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(
      path.join(dataDir, 'feed-delegated.json'),
      JSON.stringify({ version: 1, cards: [card(), { id: 'broken' }], dismissed: { 'fp-x': 'not-a-time' } }),
      'utf8',
    );
    const read = await store.read();
    expect(read.cards).toHaveLength(1);
    expect(read).not.toHaveProperty('dismissed');
  });
});
