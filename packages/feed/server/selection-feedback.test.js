import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSelectionFeedbackStore } from './selection-feedback.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const temps = [];

const makeStore = async (clock = { now: NOW }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-feed-selection-'));
  temps.push(dataDir);
  return { store: createSelectionFeedbackStore({ dataDir, now: () => clock.now }), dataDir, clock };
};

afterEach(async () => {
  while (temps.length > 0) {
    await fs.rm(temps.pop(), { recursive: true, force: true });
  }
});

const selection = (agent = 'build') => ({
  projectId: 'proj_feed',
  directory: '/work/openchamber',
  projectLabel: 'Feed app',
  model: { providerID: 'opencode', id: 'big-pickle', label: 'Big Pickle' },
  agent: { id: agent, name: 'Build' },
});

describe('selection feedback store', () => {
  it('answers an empty state for a missing file', async () => {
    const { store } = await makeStore();
    await expect(store.recent()).resolves.toEqual([]);
  });

  it('keeps only the latest answer for one card', async () => {
    const { store, clock } = await makeStore();
    await store.record({ cardId: 'authored_one', note: 'First note', kept: true, selection: selection() });
    clock.now = NOW + 1000;
    await store.record({ cardId: 'authored_one', note: 'Changed note', kept: false, selection: selection('plan') });
    const recent = await store.recent();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ cardId: 'authored_one', kept: false, note: 'Changed note' });
    expect(recent[0].selection.agent.id).toBe('plan');
  });

  it('drops old entries and caps the stored history at fifty', async () => {
    const { store, clock } = await makeStore();
    await store.record({ cardId: 'authored_old', note: 'Old note', kept: true, selection: selection() });
    clock.now = NOW + 91 * DAY;
    for (let index = 0; index < 55; index += 1) {
      await store.record({
        cardId: `authored_${index}`,
        note: `Note ${index}`,
        kept: true,
        selection: selection(),
      });
    }
    const raw = JSON.parse(await fs.readFile(path.join(store.filePath), 'utf8'));
    expect(raw.entries).toHaveLength(50);
    expect(raw.entries.some((entry) => entry.cardId === 'authored_old')).toBe(false);
    await expect(store.recent()).resolves.toHaveLength(10);
  });

  it('ignores an answer without a card or a usable setup', async () => {
    const { store } = await makeStore();
    await expect(store.record({ cardId: '', note: 'Note', kept: true, selection: selection() })).resolves.toBeNull();
    await expect(store.record({ cardId: 'authored_one', note: 'Note', kept: true, selection: null })).resolves.toBeNull();
    await expect(store.recent()).resolves.toEqual([]);
  });
});
