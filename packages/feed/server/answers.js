// The feed's collected answers. A comment on a card is read and served with a
// reply that is stored here, so the next feed open shows it and the comment
// sheet can read the whole exchange back. Nothing here is sent anywhere.

import fs from 'node:fs/promises';
import path from 'node:path';

import { asNonEmptyString, isPlainObject } from './guards.js';

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ANSWERS = 40;
const MAX_PER_CARD = 4;

const emptyState = () => ({ version: 1, answers: [] });

const readTimestamp = (value) => {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const readDepth = (value) => {
  const depth = Number(value);
  return Number.isFinite(depth) && depth > 0 ? Math.min(2, Math.trunc(depth)) : 0;
};

const normalizeAnswer = (answer) => {
  if (!isPlainObject(answer)) return null;
  const id = asNonEmptyString(answer.id);
  const cardId = asNonEmptyString(answer.cardId);
  const commentId = asNonEmptyString(answer.commentId);
  const comment = asNonEmptyString(answer.comment);
  const text = asNonEmptyString(answer.text);
  if (!id || !cardId || !commentId || !comment || !text) return null;
  return {
    id,
    cardId,
    commentId,
    comment,
    text,
    depth: readDepth(answer.depth),
    sourceSessionIds: Array.isArray(answer.sourceSessionIds)
      ? answer.sourceSessionIds.map(asNonEmptyString).filter(Boolean)
      : [],
    createdAt: readTimestamp(answer.createdAt),
  };
};

export const createAnswerStore = ({ dataDir, now = () => Date.now() }) => {
  const filePath = path.join(dataDir, 'feed-answers.json');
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
      answers: (Array.isArray(source.answers) ? source.answers : []).map(normalizeAnswer).filter(Boolean),
    };
    return state;
  };

  const prune = (current) => {
    const cutoff = now() - MAX_AGE_MS;
    const seen = new Set();
    const perCard = new Map();
    const answers = current.answers
      .filter((answer) => answer.createdAt >= cutoff)
      .sort((left, right) => right.createdAt - left.createdAt)
      .filter((answer) => {
        if (seen.has(answer.id)) return false;
        seen.add(answer.id);
        const forCard = perCard.get(answer.cardId) ?? 0;
        if (forCard >= MAX_PER_CARD) return false;
        perCard.set(answer.cardId, forCard + 1);
        return true;
      })
      .slice(0, MAX_ANSWERS);
    return { version: 1, answers };
  };

  const persist = async (next) => {
    writeChain = writeChain.then(async () => {
      try {
        await fs.writeFile(filePath, `${JSON.stringify(next)}\n`, 'utf8');
      } catch {
        // Answers are a cached reply. A failed write costs the card, never the
        // answer the caller is holding.
      }
    });
    await writeChain;
  };

  return {
    filePath,
    /** Every stored answer, newest first. */
    async read() {
      const current = prune(await load());
      return current.answers.map((answer) => ({ ...answer }));
    },
    async add(answer) {
      const current = await load();
      const normalized = normalizeAnswer(answer);
      if (!normalized) return null;
      const next = prune({
        ...current,
        answers: [normalized, ...current.answers.filter((entry) => entry.id !== normalized.id)],
      });
      state = next;
      await persist(next);
      return { ...normalized };
    },
  };
};
