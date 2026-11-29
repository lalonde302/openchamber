import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createIdeaStore } from './ideas.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const temps = [];

const makeStore = async (clock = { now: NOW }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-feed-ideas-'));
  temps.push(dataDir);
  return { store: createIdeaStore({ dataDir, now: () => clock.now }), dataDir, clock };
};

afterEach(async () => {
  while (temps.length > 0) {
    await fs.rm(temps.pop(), { recursive: true, force: true });
  }
});

const idea = (overrides = {}) => ({
  id: 'idea-abc',
  fingerprint: 'fp-abc',
  title: 'Decide the empty state',
  body: 'Pick the words the feed should use when nothing is there yet.',
  sourceSessionId: 'ses_one',
  sourceSessionTitle: 'Ship the feed',
  sourceIssue: null,
  createdAt: NOW,
  ...overrides,
});

describe('idea store', () => {
  it('answers an empty state for a missing file', async () => {
    const { store } = await makeStore();
    await expect(store.read()).resolves.toEqual({ generatedAt: 0, ideas: [] });
  });

  it('round-trips a generated set', async () => {
    const { store } = await makeStore();
    await store.replace({ ideas: [idea()], generatedAt: NOW });
    const read = await store.read();
    expect(read.generatedAt).toBe(NOW);
    expect(read.ideas).toHaveLength(1);
    expect(read.ideas[0]).toMatchObject({ id: 'idea-abc', sourceSessionId: 'ses_one' });
  });

  it('drops a suggestion older than a week', async () => {
    const clock = { now: NOW };
    const { store } = await makeStore(clock);
    await store.replace({ ideas: [idea()], generatedAt: NOW });
    clock.now = NOW + 8 * DAY;
    const read = await store.read();
    expect(read.ideas).toEqual([]);
  });

  it('ignores legacy dismissal metadata and keeps the suggestion', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(
      path.join(dataDir, 'feed-ideas.json'),
      JSON.stringify({ version: 1, generatedAt: NOW, ideas: [idea()], dismissed: { 'fp-abc': NOW } }),
      'utf8',
    );

    const read = await store.read();
    expect(read.ideas.map((entry) => entry.id)).toEqual(['idea-abc']);
    expect(read).not.toHaveProperty('dismissed');
  });

  it('recovers from a malformed file', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(path.join(dataDir, 'feed-ideas.json'), '{not json', 'utf8');
    await expect(store.read()).resolves.toEqual({ generatedAt: 0, ideas: [] });
  });
});
