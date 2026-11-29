import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createAnswerStore } from './answers.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const temps = [];

const makeStore = async (clock = { now: NOW }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-feed-answers-'));
  temps.push(dataDir);
  return { store: createAnswerStore({ dataDir, now: () => clock.now }), dataDir, clock };
};

afterEach(async () => {
  while (temps.length > 0) {
    await fs.rm(temps.pop(), { recursive: true, force: true });
  }
});

const answer = (overrides = {}) => ({
  id: 'answer-abc',
  cardId: 'ses_one',
  commentId: 'answer-abc:comment',
  comment: 'What does the feed show now?',
  text: 'It lists goals.',
  depth: 0,
  sourceSessionIds: [],
  createdAt: NOW,
  ...overrides,
});

describe('answer store', () => {
  it('answers an empty state for a missing file', async () => {
    const { store } = await makeStore();
    await expect(store.read()).resolves.toEqual([]);
  });

  it('round-trips a stored answer and reads them back newest first', async () => {
    const { store } = await makeStore();
    await store.add(answer());
    await store.add(answer({ id: 'answer-def', cardId: 'ses_two', commentId: 'answer-def:comment' }));
    const stored = await store.read();
    expect(stored.map((entry) => entry.id)).toEqual(['answer-def', 'answer-abc']);
  });

  it('drops a stored answer older than a week', async () => {
    const clock = { now: NOW };
    const { store } = await makeStore(clock);
    await store.add(answer());
    clock.now = NOW + 8 * DAY;
    await expect(store.read()).resolves.toEqual([]);
  });

  it('refuses an answer with no comment or no reply', async () => {
    const { store } = await makeStore();
    await expect(store.add(answer({ text: '' }))).resolves.toBeNull();
    await expect(store.add(answer({ comment: '' }))).resolves.toBeNull();
    await expect(store.read()).resolves.toEqual([]);
  });

  it('recovers from a malformed file', async () => {
    const { store, dataDir } = await makeStore();
    await fs.writeFile(path.join(dataDir, 'feed-answers.json'), '{not json', 'utf8');
    await expect(store.read()).resolves.toEqual([]);
  });
});
