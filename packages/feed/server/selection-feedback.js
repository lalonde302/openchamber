// Feedback on the project, model, and agent picked for a card's session. Kept
// on this machine and read only by the next card's selection prompt.

import fs from 'node:fs/promises';
import path from 'node:path';

import { asNonEmptyString, isPlainObject } from './guards.js';
import { normalizeSelection } from './selection.js';

const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 50;
const MAX_PROMPT_ENTRIES = 10;

const emptyState = () => ({ version: 1, entries: [] });

const normalizeEntry = (entry) => {
  if (!isPlainObject(entry)) return null;
  const cardId = asNonEmptyString(entry.cardId);
  const selection = normalizeSelection(entry.selection);
  if (!cardId || !selection) return null;
  return {
    cardId,
    note: (asNonEmptyString(entry.note) ?? '').slice(0, 240),
    kept: entry.kept === true,
    selection,
    at: Number(entry.at) > 0 ? Number(entry.at) : 0,
  };
};

export const createSelectionFeedbackStore = ({ dataDir, now = () => Date.now() }) => {
  const filePath = path.join(dataDir, 'feed-selection-feedback.json');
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
    const source = isPlainObject(parsed) ? parsed : {};
    state = {
      version: 1,
      entries: (Array.isArray(source.entries) ? source.entries : []).map(normalizeEntry).filter(Boolean),
    };
    return state;
  };

  const prune = (current) => {
    const cutoff = now() - MAX_AGE_MS;
    const unique = new Map();
    for (const entry of current.entries) {
      if (entry.at < cutoff) continue;
      const previous = unique.get(entry.cardId);
      if (!previous || entry.at >= previous.at) unique.set(entry.cardId, entry);
    }
    return {
      version: 1,
      entries: [...unique.values()].sort((left, right) => right.at - left.at).slice(0, MAX_ENTRIES),
    };
  };

  const persist = async (next) => {
    const task = writeChain.catch(() => {}).then(
      () => fs.writeFile(filePath, `${JSON.stringify(next)}\n`, 'utf8'),
    );
    writeChain = task;
    await task;
  };

  return {
    filePath,
    /** Recent choices, newest first, for the next selection prompt. */
    async recent() {
      const current = prune(await load());
      return current.entries.slice(0, MAX_PROMPT_ENTRIES).map((entry) => ({ ...entry }));
    },
    /** One card keeps only its latest answer, so a second tap replaces the first. */
    async record({ cardId, note, kept, selection }) {
      const normalized = normalizeSelection(selection);
      if (!cardId || !normalized) return null;
      const current = await load();
      const entry = normalizeEntry({
        cardId,
        note,
        kept: kept === true,
        selection: normalized,
        at: now(),
      });
      const others = current.entries.filter((item) => item.cardId !== cardId);
      const next = prune({ version: 1, entries: [...others, entry] });
      state = next;
      await persist(next);
      return { ...entry };
    },
  };
};
