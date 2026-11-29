// The feed's standalone records: cards the delegator wrote from session
// signals and cards the reader created from a note. Each stands on its own
// rather than being a view of one session. Stored beside the other server
// stores on this machine. Nothing here is sent anywhere.

import fs from 'node:fs/promises';
import path from 'node:path';

import { asNonEmptyString, isPlainObject } from './guards.js';
import { normalizeSelection } from './selection.js';

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Delegated cards are the user's kept records, so the cap sits above the suggestions'. */
const MAX_CARDS = 20;

/** A delegated card names at most this many source sessions. */
const MAX_DELEGATED_SOURCES = 6;

/** The writers that may stamp a card's kicker. Anything else reads as a signal. */
const CARD_LABEL_KEYS = new Set(['feed.delegated.kicker', 'feed.authored.kicker', 'feed.recording.kicker']);

const VIDEO_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_VIDEO_PATH_LENGTH = 512;

const readTimestamp = (value) => {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const readVideoPath = (value) => {
  const path = asNonEmptyString(value) ?? '';
  if (!path || path.length > MAX_VIDEO_PATH_LENGTH || path.includes('\\')) return '';
  return path.split('/').every((segment) => segment !== '..' && segment !== '.' && VIDEO_SEGMENT_PATTERN.test(segment))
    ? path
    : '';
};

const normalizeVideo = (video) => {
  if (!isPlainObject(video)) return null;
  const objectPath = readVideoPath(video.objectPath);
  if (!objectPath) return null;
  return { objectPath, posterPath: readVideoPath(video.posterPath) };
};

const copyCard = (card) => ({
  ...card,
  sources: card.sources.map((source) => ({ ...source })),
  selection: card.selection ? normalizeSelection(card.selection) : null,
  video: card.video ? { ...card.video } : null,
});

const normalizeSource = (source) => {
  if (!isPlainObject(source)) return null;
  const id = asNonEmptyString(source.id);
  if (!id) return null;
  return { id, title: asNonEmptyString(source.title) ?? '' };
};

const normalizeCard = (card) => {
  if (!isPlainObject(card)) return null;
  const id = asNonEmptyString(card.id);
  const fingerprint = asNonEmptyString(card.fingerprint);
  const title = asNonEmptyString(card.title);
  const body = asNonEmptyString(card.body);
  if (!id || !fingerprint || !title || !body) return null;
  const createdAt = readTimestamp(card.createdAt);
  const updatedAt = readTimestamp(card.updatedAt) || createdAt;
  return {
    id,
    fingerprint,
    labelKey: CARD_LABEL_KEYS.has(asNonEmptyString(card.labelKey)) ? card.labelKey : 'feed.delegated.kicker',
    askable: card.askable === true,
    title,
    body,
    directoryLabel: asNonEmptyString(card.directoryLabel) ?? '',
    sources: (Array.isArray(card.sources) ? card.sources : []).map(normalizeSource).filter(Boolean).slice(0, MAX_DELEGATED_SOURCES),
    selection: normalizeSelection(card.selection),
    createdAt,
    updatedAt,
    lastSignalAt: readTimestamp(card.lastSignalAt) || updatedAt,
    video: normalizeVideo(card.video),
  };
};

export const createDelegatedStore = ({ dataDir, now = () => Date.now() }) => {
  const filePath = path.join(dataDir, 'feed-delegated.json');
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
      cards: (Array.isArray(source.cards) ? source.cards : []).map(normalizeCard).filter(Boolean),
    };
    return state;
  };

  const prune = (current) => {
    const cutoff = now() - MAX_AGE_MS;
    const seen = new Set();
    const cards = current.cards
      .filter((card) => card.updatedAt >= cutoff)
      .filter((card) => {
        if (seen.has(card.id)) return false;
        seen.add(card.id);
        return true;
      })
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_CARDS);
    return { version: 1, cards };
  };

  const persist = async (next) => {
    // A failed write surfaces: records are the user's kept content, so a
    // silently lost card would report success. A later write starts over
    // rather than failing forever with the chain.
    const task = writeChain.catch(() => {}).then(
      () => fs.writeFile(filePath, `${JSON.stringify(next)}\n`, 'utf8'),
    );
    writeChain = task;
    await task;
  };

  return {
    filePath,
    /** The stored cards, newest first. */
    async read() {
      const current = prune(await load());
      return { cards: current.cards.map(copyCard) };
    },
    /**
     * Store one card. The same fingerprint never stores twice: the answer
     * carries the existing card so the caller can update it instead.
     */
    async add(card) {
      const current = prune(await load());
      const normalized = normalizeCard(card);
      if (!normalized) return { ok: false };
      const existing = current.cards.find((entry) => entry.id === normalized.id || entry.fingerprint === normalized.fingerprint);
      if (existing) return { ok: false, existing: copyCard(existing) };
      const next = prune({ ...current, cards: [...current.cards, normalized] });
      state = next;
      await persist(next);
      return { ok: true, card: copyCard(normalized) };
    },
    /** A signal reached an existing card: its record moves forward in the feed. */
    async touch(id) {
      const current = prune(await load());
      const card = current.cards.find((entry) => entry.id === id);
      if (!card) return null;
      card.updatedAt = now();
      card.lastSignalAt = card.updatedAt;
      const next = prune(current);
      state = next;
      await persist(next);
      return copyCard(card);
    },
  };
};
