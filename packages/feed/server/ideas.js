// The feed's generated suggestions, stored beside the other server stores on
// this machine. An idea is a proposal, not work: it names the session and
// optional linked issue it came from. Nothing here is sent anywhere.

import fs from 'node:fs/promises';
import path from 'node:path';

import { asNonEmptyString, isPlainObject } from './guards.js';

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_IDEAS = 12;

/** A feed opened within this window reuses the last generation. */
export const IDEAS_CACHE_MS = 6 * 60 * 60 * 1000;

const readTimestamp = (value) => {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const normalizeIssue = (issue) => {
  if (!isPlainObject(issue)) return null;
  const identifier = asNonEmptyString(issue.identifier);
  const title = asNonEmptyString(issue.title);
  const url = asNonEmptyString(issue.url);
  if (!identifier && !title) return null;
  return { identifier: identifier ?? '', title: title ?? '', url: url ?? '' };
};

const normalizeIdea = (idea) => {
  if (!isPlainObject(idea)) return null;
  const id = asNonEmptyString(idea.id);
  const fingerprint = asNonEmptyString(idea.fingerprint);
  const title = asNonEmptyString(idea.title);
  const body = asNonEmptyString(idea.body);
  const sourceSessionId = asNonEmptyString(idea.sourceSessionId);
  if (!id || !fingerprint || !title || !body || !sourceSessionId) return null;
  return {
    id,
    fingerprint,
    title,
    body,
    sourceSessionId,
    sourceSessionTitle: asNonEmptyString(idea.sourceSessionTitle) ?? '',
    sourceIssue: normalizeIssue(idea.sourceIssue),
    createdAt: readTimestamp(idea.createdAt),
  };
};

export const createIdeaStore = ({ dataDir, now = () => Date.now() }) => {
  const filePath = path.join(dataDir, 'feed-ideas.json');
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
      generatedAt: readTimestamp(source.generatedAt),
      ideas: (Array.isArray(source.ideas) ? source.ideas : []).map(normalizeIdea).filter(Boolean),
    };
    return state;
  };

  const prune = (current) => {
    const cutoff = now() - MAX_AGE_MS;
    const seen = new Set();
    const ideas = current.ideas
      .filter((idea) => idea.createdAt >= cutoff)
      .filter((idea) => {
        if (seen.has(idea.id)) return false;
        seen.add(idea.id);
        return true;
      })
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, MAX_IDEAS);
    return { version: 1, generatedAt: current.generatedAt, ideas };
  };

  const persist = async (next) => {
    writeChain = writeChain.then(async () => {
      try {
        await fs.writeFile(filePath, `${JSON.stringify(next)}\n`, 'utf8');
      } catch {
        // Ideas are a cache. A failed write costs a regeneration, never the
        // answer the caller is holding.
      }
    });
    await writeChain;
  };

  return {
    filePath,
    /** The stored ideas that have not expired. */
    async read() {
      const current = prune(await load());
      return {
        generatedAt: current.generatedAt,
        ideas: current.ideas.map((idea) => ({ ...idea })),
      };
    },
    async replace({ ideas, generatedAt }) {
      const current = prune(await load());
      const next = prune({
        ...current,
        generatedAt: readTimestamp(generatedAt) || now(),
        ideas: (Array.isArray(ideas) ? ideas : []).map(normalizeIdea).filter(Boolean),
      });
      state = next;
      await persist(next);
      return { ideas: next.ideas.map((idea) => ({ ...idea })), generatedAt: next.generatedAt };
    },
  };
};
