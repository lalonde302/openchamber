// Turns the OpenCode session list into feed cards. Everything here is pure:
// the runtime fetches the sessions, the archive state and the file-backed
// objectives; these functions only classify, order and shape them, so the card
// rules (which sessions appear, in which order, when the newest post is stale)
// are testable without a server.

import path from 'path';

import { asNonEmptyString, isPlainObject, isString } from './guards.js';

import { CANDIDATE_TITLE_CHAR_LIMIT, clip, OBJECTIVE_EXCERPT_CHAR_LIMIT, THREAD_CANDIDATE_LIMIT } from './prompt.js';

/** A session with no goal stays a card only while it has moved this recently. */
export const ACTIVE_SESSION_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export const MAX_FEED_CARDS = 40;

/** Pending questions are rare and blocking; more than this is a list, not a feed. */
export const MAX_QUESTION_CARDS = 5;

/** Answers are responses to the user's own comments, so the feed keeps a few. */
export const MAX_ANSWER_CARDS = 4;

/** Posts are immutable; the store keeps this many per session, newest kept. */
export const MAX_STORED_POSTS = 20;

/** A card carries at most this many posts on the wire, newest kept. */
export const MAX_CARD_POSTS = 10;

/** A timestamp from session metadata: a positive finite number, otherwise 0. */
const toTimestamp = (value) => {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : 0;
};

/** FNV-1a over a string: a short stable key for a candidate list. */
export const hashString = (value) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
};

/**
 * The next post's id: the generation time in base36, suffixed when a same-
 * millisecond post already took the base id, so ids stay deterministic and
 * unique within the card's history.
 */
export const nextPostId = (generatedAt, stored) => {
  const taken = new Set(stored.map((post) => post.id));
  const base = `post-${generatedAt.toString(36)}`;
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const id = `${base}-${suffix}`;
    if (!taken.has(id)) return id;
  }
};

/** The goal this session carries, or null when it carries none. */
export const normalizeGoal = (metadata) => {
  if (!isPlainObject(metadata)) return null;
  const namespace = metadata.openchamber;
  if (!isPlainObject(namespace)) return null;
  const goal = namespace.goal;
  if (!isPlainObject(goal)) return null;
  const id = asNonEmptyString(goal.id);
  const status = asNonEmptyString(goal.status);
  if (!id || !status) return null;
  return {
    id,
    status,
    objective: asNonEmptyString(goal.objective) ?? '',
    objectiveFile: goal.objectiveFile === true,
    updatedAt: toTimestamp(goal.updatedAt),
  };
};

/**
 * The posts as session metadata holds them. This is the migration reader: the
 * store imports what a card already said before the feed owned its posts. The
 * legacy single-update shape is read as the first post, so nothing a card
 * already said is lost. `posts` wins over the legacy keys when both are
 * present.
 */
export const parseStoredPosts = (metadata) => {
  if (!isPlainObject(metadata)) return [];
  const namespace = metadata.openchamber;
  if (!isPlainObject(namespace)) return [];
  const feed = namespace.feed;
  if (!isPlainObject(feed)) return [];

  const postFrom = (raw, fallbackId) => {
    const text = asNonEmptyString(raw?.text);
    const generatedAt = toTimestamp(raw?.generatedAt);
    if (!text || !generatedAt) return null;
    // A post without an id cannot be referenced or keyed, so it is dropped
    // unless the caller derives one (the legacy single-update shape does).
    const id = asNonEmptyString(raw?.id) ?? fallbackId;
    if (!id) return null;
    const parentId = asNonEmptyString(raw?.parentId) ?? null;
    return { id, text, generatedAt, parentId };
  };

  if (Array.isArray(feed.posts)) {
    const posts = [];
    for (const raw of feed.posts) {
      const post = postFrom(raw);
      if (post) posts.push(post);
    }
    return posts;
  }

  const legacy = postFrom(feed, `post-${toTimestamp(feed.generatedAt).toString(36)}`);
  return legacy ? [legacy] : [];
};

/**
 * A post is fresh while the card's work unit has not moved since it was
 * written. The post carries the source revision it saw, so the comparison is
 * between two stored values rather than between a post and live metadata. Only
 * the newest post is ever judged: an earlier post stays on the card whatever
 * the session does next.
 */
export const isPostFresh = ({ post, card }) => {
  if (!post) return false;
  if ((post.sourceIdleAt ?? 0) < (card?.sourceIdleAt ?? 0)) return false;
  if (!card?.sourceGoalId) return true;
  if (post.sourceGoalId !== card.sourceGoalId) return false;
  return (post.goalUpdatedAt ?? 0) >= (card.goalUpdatedAt ?? 0);
};

/** The last path segment of the session directory, for a card label. */
export const directoryLabel = (directory) => {
  if (!isString(directory) || !directory) return '';
  return path.basename(directory) || directory;
};

/**
 * The directory a session belongs to. OpenCode 2.x keeps it at
 * `location.directory`; the feed scopes its client, its messages and its
 * Small Model lookup by it, so reading the wrong field silently detaches the
 * whole surface from the project it describes.
 */
const sessionDirectory = (session) => {
  const location = session?.location;
  if (!isPlainObject(location)) return '';
  return asNonEmptyString(location.directory) ?? '';
};

/** The wire session record reduced to the fields the feed reads. */
export const normalizeSessionRow = (session) => ({
  id: asNonEmptyString(session?.id) ?? '',
  title: asNonEmptyString(session?.title) ?? '',
  directory: sessionDirectory(session),
  parentID: asNonEmptyString(session?.parentID) ?? null,
  metadata: isPlainObject(session?.metadata) ? session.metadata : null,
  model: isPlainObject(session?.model) ? session.model : null,
  time: {
    updated: toTimestamp(session?.time?.updated),
    idle: toTimestamp(session?.time?.idle),
    archived: toTimestamp(session?.time?.archived),
  },
});

const isArchived = (archived, id) => archived?.has?.(id) === true;

/** A session a card may represent: identified, top-level, not put away. */
const isCardSession = (row, archived) =>
  Boolean(row.id) && !row.parentID && !row.time.archived && !isArchived(archived, row.id);

/**
 * Cards in display order: goal sessions first-class, active sessions as
 * fallback, both by last activity, newest first. The cap drops the oldest
 * fallback cards only — a goal is never left out of its own feed.
 */
export const composeCards = ({ sessions, archived, now }) => {
  const entries = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const row = normalizeSessionRow(session);
    if (!isCardSession(row, archived)) continue;
    const goal = normalizeGoal(row.metadata);
    if (goal) {
      entries.push({ row, goal });
      continue;
    }
    if (row.title && row.time.updated >= now - ACTIVE_SESSION_WINDOW_MS) entries.push({ row, goal: null });
  }

  entries.sort((left, right) => right.row.time.updated - left.row.time.updated);
  const kept = entries.slice(0, MAX_FEED_CARDS);
  for (const entry of entries.slice(MAX_FEED_CARDS)) {
    if (entry.goal) kept.push(entry);
  }
  return kept;
};

/**
 * The snapshot a work card keeps of its session. The feed owns the card from
 * here: the source revision travels with it, so freshness is decided without
 * reading the session's metadata again.
 */
export const cardSnapshotFor = ({ row, goal, objectiveText }) => {
  const objective = goal
    ? (asNonEmptyString(goal.objective) ?? asNonEmptyString(objectiveText) ?? '')
    : '';
  return {
    id: row.id,
    work: true,
    labelKey: null,
    askable: true,
    replyTo: '',
    sourceSessionId: row.id,
    sources: [],
    sourceGoalId: goal?.id ?? null,
    sessionTitle: row.title,
    title: row.title,
    directoryLabel: directoryLabel(row.directory),
    goalStatus: goal?.status ?? null,
    objectiveExcerpt: goal ? clip(objective, OBJECTIVE_EXCERPT_CHAR_LIMIT) : '',
    body: '',
    answerComment: '',
    issue: null,
    formId: null,
    fingerprint: '',
    createdAt: row.time.updated,
    sourceUpdatedAt: row.time.updated,
    sourceIdleAt: row.time.idle,
    goalUpdatedAt: goal?.updatedAt ?? 0,
  };
};

/**
 * What a prompt calls the card, read off what it carries: the session's work
 * names itself, a form is a question, a reply is a reply, and the rest is a
 * record a writer proposed. There is no stored kind behind this.
 */
export const cardDescriptor = (card) => {
  if (card.work) return card.sourceGoalId ? 'goal' : 'session';
  if (card.formId) return 'question';
  if (card.replyTo) return 'reply';
  return 'record';
};

/** One card as the feed surface receives it, whatever it is about. The card's
 * own attachments are the optional fields; the capability flags say what the
 * surface may do with it, so no view has to know which attachments it holds. */
export const cardFor = ({ card, posts = [], commentCount = 0, liked = false }) => {
  const kept = (Array.isArray(posts) ? posts : []).slice(-MAX_CARD_POSTS);
  const latest = kept.length > 0 ? kept[kept.length - 1] : null;
  return {
    id: card.id,
    sessionId: card.sourceSessionId,
    sessionTitle: card.sessionTitle,
    labelKey: card.labelKey ?? null,
    title: card.title,
    directoryLabel: card.directoryLabel,
    createdAt: card.createdAt || 0,
    updatedAt: card.sourceUpdatedAt,
    body: card.body || null,
    answeredComment: card.answerComment || null,
    goal: card.sourceGoalId ? { status: card.goalStatus, objectiveExcerpt: card.objectiveExcerpt } : null,
    posts: kept.map((post) => ({ id: post.id, text: post.text, generatedAt: post.generatedAt, parentId: post.parentId })),
    latestFresh: Boolean(latest && isPostFresh({ post: latest, card })),
    issue: card.issue,
    formId: card.formId || null,
    // The weak session references, present only when the writer gave some.
    sources: (card.sources ?? []).length > 0
      ? (card.sources ?? []).map((source) => ({ sessionId: source.id, title: source.title }))
      : undefined,
    canPost: card.work === true,
    canShowMedia: card.work === true,
    canPlayVideo: Boolean(card.video),
    video: card.video
      ? { objectPath: card.video.objectPath, posterPath: card.video.posterPath ?? '' }
      : undefined,
    preview: card.preview
      ? {
        url: card.preview.url,
        provider: card.preview.provider ?? 'web',
        branch: card.preview.branch ?? '',
        prNumber: card.preview.prNumber ?? null,
        commitSha: card.preview.commitSha ?? '',
        label: card.preview.label ?? '',
        expiresAt: card.preview.expiresAt ?? null,
        updatedAt: card.preview.updatedAt ?? card.sourceUpdatedAt ?? 0,
      }
      : undefined,
    selection: card.selection ?? undefined,
    commentCount,
    liked: liked === true,
  };
};

/**
 * Questions waiting in another session, as card snapshots. A form is live
 * state: it exists until the user answers or cancels it, so this composes from
 * the server's pending-request snapshot instead of generating anything.
 *
 * Only a session the feed already shows can own one. A form in a subagent, an
 * archived session, or a session deleted since the event is not a card.
 */
export const questionSnapshotsFor = ({ sessions, archived, pending }) => {
  const rows = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const row = normalizeSessionRow(session);
    if (isCardSession(row, archived)) rows.set(row.id, row);
  }

  const cards = [];
  for (const [sessionId, entry] of Object.entries(isPlainObject(pending) ? pending : {})) {
    const row = rows.get(sessionId);
    if (!row) continue;
    const forms = Array.isArray(entry?.forms) ? entry.forms : [];
    for (const form of forms) {
      const formId = asNonEmptyString(form?.id);
      if (!formId) continue;
      const title = asNonEmptyString(form?.title) ?? row.title;
      cards.push({
        id: `question-${formId}`,
        work: false,
        labelKey: 'feed.question.kicker',
            askable: true,
        replyTo: '',
        sourceSessionId: row.id,
        sources: [],
        sourceGoalId: null,
        sessionTitle: row.title,
        title: clip(title, CANDIDATE_TITLE_CHAR_LIMIT) || 'Question',
        directoryLabel: directoryLabel(row.directory),
        goalStatus: null,
        objectiveExcerpt: '',
        body: '',
        answerComment: '',
        issue: null,
        formId,
        fingerprint: '',
        createdAt: row.time.updated,
        sourceUpdatedAt: row.time.updated,
        sourceIdleAt: 0,
        goalUpdatedAt: 0,
      });
    }
  }

  cards.sort((left, right) => right.sourceUpdatedAt - left.sourceUpdatedAt);
  return cards.slice(0, MAX_QUESTION_CARDS);
};

/** One stored suggestion as a card snapshot, grounded in the session it came from. */
export const ideaSnapshotFor = ({ idea, sourceRow }) => ({
  id: idea.id,
  work: false,
  labelKey: 'feed.idea.kicker',
  askable: true,
  replyTo: '',
  sourceSessionId: idea.sourceSessionId,
  sources: [],
  sourceGoalId: null,
  sessionTitle: sourceRow.title,
  title: idea.title,
  directoryLabel: directoryLabel(sourceRow.directory),
  goalStatus: null,
  objectiveExcerpt: '',
  body: idea.body,
  answerComment: '',
  issue: idea.sourceIssue ?? null,
  formId: null,
  fingerprint: idea.fingerprint ?? '',
  createdAt: idea.createdAt,
  sourceUpdatedAt: idea.createdAt,
  sourceIdleAt: 0,
  goalUpdatedAt: 0,
});

/** One stored reply as a card snapshot, carrying the comment it answered. */
export const answerSnapshotFor = ({ answer, sourceRow }) => ({
  id: answer.id,
  work: false,
  labelKey: 'feed.answer.kicker',
  askable: true,
  replyTo: answer.cardId,
  sourceSessionId: answer.cardId,
  sources: [],
  sourceGoalId: null,
  sessionTitle: sourceRow.title,
  title: sourceRow.title,
  directoryLabel: directoryLabel(sourceRow.directory),
  goalStatus: null,
  objectiveExcerpt: '',
  body: answer.text,
  answerComment: answer.comment,
  issue: null,
  formId: null,
  fingerprint: '',
  createdAt: answer.createdAt,
  sourceUpdatedAt: answer.createdAt,
  sourceIdleAt: 0,
  goalUpdatedAt: 0,
});

/** One delegated card as a snapshot: its own record, weakly tied to its sources. */
export const delegatedSnapshotFor = ({ card }) => ({
  id: card.id,
  work: false,
  labelKey: card.labelKey ?? 'feed.delegated.kicker',
  askable: card.askable === true,
  replyTo: '',
  sourceSessionId: card.sources?.[0]?.id ?? '',
  sources: card.sources ?? [],
  sourceGoalId: null,
  sessionTitle: '',
  title: card.title,
  directoryLabel: card.directoryLabel,
  goalStatus: null,
  objectiveExcerpt: '',
  body: card.body,
  answerComment: '',
  issue: null,
  formId: null,
  fingerprint: card.fingerprint ?? '',
  createdAt: card.createdAt,
  sourceUpdatedAt: card.updatedAt,
  sourceIdleAt: 0,
  goalUpdatedAt: 0,
  selection: card.selection ?? null,
  video: card.video ?? null,
});

/** Delegated cards and suggestions are the records a writer proposed. */
const MAX_RECORD_CARDS = 9;

const compareNewest = (left, right) =>
  right.card.sourceUpdatedAt - left.card.sourceUpdatedAt
  || (right.card.createdAt ?? 0) - (left.card.createdAt ?? 0);

const newestCapped = (entries, limit) => entries.slice().sort(compareNewest).slice(0, limit);

/**
 * Chronological display order. Cards keep their eligibility caps, then every
 * card that made the cut is sorted newest first. A stable sort keeps work ahead
 * of side cards on an exact tie, and keeps composition order within a group.
 * Preview cards (playable deploys) are pinned first so the newest build is
 * immediately visible.
 */
export const orderCardsNewestFirst = ({ questions = [], answers = [], records = [], sessions = [] }) => {
  const previews = records.filter((entry) => Boolean(entry?.card?.preview?.url));
  const otherRecords = newestCapped(
    records.filter((entry) => !entry?.card?.preview?.url),
    MAX_RECORD_CARDS,
  );
  const rest = [
    ...sessions.slice().sort(compareNewest),
    ...newestCapped(questions, MAX_QUESTION_CARDS),
    ...newestCapped(answers, MAX_ANSWER_CARDS),
    ...otherRecords,
  ].sort(compareNewest);
  return [...previews.slice().sort(compareNewest), ...rest];
};

/**
 * The sessions the threads call may choose from: every card-eligible session
 * except the subject, newest first, capped so the prompt stays small. The
 * rows are also what a chosen id resolves back to.
 */
export const buildThreadCandidates = ({ sessions, archived, subjectId }) => {
  const rows = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const row = normalizeSessionRow(session);
    if (!isCardSession(row, archived) || row.id === subjectId) continue;
    rows.push(row);
  }
  rows.sort((left, right) => right.time.updated - left.time.updated);
  return rows.slice(0, THREAD_CANDIDATE_LIMIT).map((row) => ({
    sessionId: row.id,
    title: clip(row.title, CANDIDATE_TITLE_CHAR_LIMIT),
    directoryLabel: directoryLabel(row.directory),
    updatedAt: row.time.updated,
    kind: normalizeGoal(row.metadata) ? 'goal' : 'session',
  }));
};
