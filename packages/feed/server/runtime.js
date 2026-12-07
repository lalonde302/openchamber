// The feed runtime: reads the session list, composes cards, and generates one
// card's next post or its related threads on demand through the small-model
// chain. Generation is on demand because a small model call costs money and a
// local endpoint slot: the surface asks when a card becomes visible, and a
// newest post that still describes the session is served instead of a new
// one.

import fs from 'node:fs/promises';
import path from 'node:path';

import { OpenCode } from '@opencode/client';

import { asNonEmptyString, isPlainObject } from './guards.js';
import { normalizeSelection, selectionForPrompt } from './selection.js';

import {
  answerSnapshotFor,
  buildThreadCandidates,
  cardDescriptor,
  cardFor,
  cardSnapshotFor,
  composeCards,
  delegatedSnapshotFor,
  directoryLabel,
  hashString,
  ideaSnapshotFor,
  isPostFresh,
  MAX_CARD_POSTS,
  MAX_STORED_POSTS,
  nextPostId,
  normalizeGoal,
  normalizeSessionRow,
  orderCardsNewestFirst,
  parseStoredPosts,
  questionSnapshotsFor,
} from './compose.js';
import { createFeedPassStore } from './pass.js';
import { recordModelCall } from './trace.js';
import {
  ANSWER_COMMENT_CHAR_LIMIT,
  ANSWER_HEAD_CHAR_LIMIT,
  ANSWER_MAX_OUTPUT_TOKENS,
  ANSWER_RESPONSE_SCHEMA,
  ANSWER_SESSION_LIMIT,
  ANSWER_TEXT_CHAR_LIMIT,
  AUTHORED_BODY_CHAR_LIMIT,
  AUTHORED_CONTEXT_CHAR_LIMIT,
  AUTHORED_MAX_OUTPUT_TOKENS,
  AUTHORED_RESPONSE_SCHEMA,
  AUTHORED_TITLE_CHAR_LIMIT,
  CARD_PROJECT_RESPONSE_SCHEMA,
  CARD_SELECTION_RESPONSE_SCHEMA,
  buildAgentLaunchPrompt,
  buildAnswerPrompt,
  buildAnswerSystemPrompt,
  buildAuthoredCardPrompt,
  buildAuthoredCardSystemPrompt,
  buildCardProjectPrompt,
  buildCardProjectSystemPrompt,
  buildCardSelectionPrompt,
  buildCardSelectionSystemPrompt,
  buildIdeasPrompt,
  buildIdeasSystemPrompt,
  buildThreadsPrompt,
  buildThreadsSystemPrompt,
  buildUpdatePrompt,
  buildUpdateSystemPrompt,
  clip,
  IDEAS_RESPONSE_SCHEMA,
  IDEA_BODY_CHAR_LIMIT,
  IDEA_ISSUE_LIMIT,
  IDEA_LIMIT,
  IDEA_MAX_OUTPUT_TOKENS,
  IDEA_SOURCE_LIMIT,
  IDEA_TITLE_CHAR_LIMIT,
  THREAD_HEAD_CHAR_LIMIT,
  THREAD_LIMIT,
  THREAD_MAX_OUTPUT_TOKENS,
  THREADS_RESPONSE_SCHEMA,
  THREAD_WORK_CHAR_LIMIT,
  validateSessionLinks,
  UPDATE_CONTEXT_CHAR_LIMIT,
  UPDATE_MAX_OUTPUT_TOKENS,
  UPDATE_TEXT_CHAR_LIMIT,
} from './prompt.js';
import { IDEAS_CACHE_MS } from './ideas.js';
import {
  buildIntentPrompt,
  buildIntentSystemPrompt,
  INTENT_READING_CHAR_LIMIT,
  INTENT_RESPONSE_SCHEMA,
  INTENT_TEXT_CHAR_LIMIT,
  parseIntent,
} from './intent.js';

const SESSION_PAGE_SIZE = 100;
// A feed that stops at a thousand sessions loses nothing anybody scrolls to.
const MAX_SESSION_PAGES = 10;
const MESSAGE_CONTEXT_PAGE_SIZE = 25;
const THREAD_CACHE_LIMIT = 200;
// The setup prompts read bounded catalogues: a few good choices beat a dump.
const CARD_PROJECT_LIMIT = 12;
const CARD_MODEL_LIMIT = 24;
const CARD_AGENT_LIMIT = 12;
const CARD_DECISION_MAX_OUTPUT_TOKENS = 220;

/** A failure the routes translate into a status and a JSON body. */
class FeedError extends Error {
  constructor(statusCode, message, code) {
    super(message);
    this.name = 'FeedError';
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

const isNotFoundError = (error) =>
  Number(error?.statusCode ?? error?.status) === 404 || /not found/i.test(String(error?.message ?? ''));

const messageText = (message) => {
  const direct = asNonEmptyString(message?.text);
  if (direct) return direct;
  if (!Array.isArray(message?.content)) return '';
  const parts = [];
  for (const part of message.content) {
    if (part?.type !== 'text') continue;
    const text = asNonEmptyString(part.text);
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
};

/** Keeps one in-flight run per key so two visible cards cannot pay twice. */
const runOnce = (registry, key, task) => {
  const running = registry.get(key);
  if (running) return running;
  const wrapped = task().finally(() => {
    registry.delete(key);
  });
  registry.set(key, wrapped);
  return wrapped;
};

export function createFeedRuntime({
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  getSmallModelService,
  archiveStore = null,
  feedStore = null,
  readObjective,
  createOpenCodeClient = null,
  engagementStore = null,
  ideaStore = null,
  answerStore = null,
  delegatedStore = null,
  selectionFeedbackStore = null,
  listConfiguredProjects = null,
  getDefaultDirectory = null,
  emitSessionCreatedEvent = null,
  readPendingRequests = null,
  supabaseVideo = null,
  supabasePreviewSync = null,
  now = () => Date.now(),
}) {
  const threadCache = new Map();
  const mediaCache = new Map();
  const updateInflight = new Map();
  const mediaInflight = new Map();
  const commentInflight = new Map();
  const ideaInflight = new Map();
  const passStore = createFeedPassStore({ now });

  // Directory-scoped calls carry the directory as a header; a global list call
  // (no directory) starts no location. Session routes resolve the session's own
  // location, so only the message read names the directory.
  const createClient = (directory) => {
    if (createOpenCodeClient) return createOpenCodeClient(directory);
    const headers = { ...getOpenCodeAuthHeaders() };
    if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
    return OpenCode.make({ baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''), headers });
  };

  // The archive store is the authority on what the user put away. Without it
  // the answer cannot be told from "nothing is archived", so the request fails
  // rather than showing put-away sessions as if they were live.
  const readArchivedIds = () => {
    if (!archiveStore?.getAll) {
      throw new FeedError(500, 'archive state is unavailable', 'archive-unavailable');
    }
    let stored;
    try {
      stored = archiveStore.getAll();
    } catch {
      throw new FeedError(500, 'archive state is unavailable', 'archive-unavailable');
    }
    const ids = new Set();
    for (const id of Object.keys(stored ?? {})) ids.add(id);
    return ids;
  };

  const isArchivedSession = (sessionId) => archiveStore?.isArchived?.(sessionId) === true;

  const listAllSessions = async () => {
    const client = createClient(null);
    const sessions = [];
    let cursor = '';
    for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
      // v2 pages newest first and answers `cursor: { next }`; the direction is
      // fixed by the first request and the cursor carries it on.
      const input = { limit: SESSION_PAGE_SIZE };
      if (cursor) input.cursor = cursor;
      else input.order = 'desc';
      let response;
      try {
        response = await client.session.list(input);
      } catch {
        throw new FeedError(502, 'the session list is unavailable', 'sessions-unavailable');
      }
      for (const item of Array.isArray(response?.data) ? response.data : []) {
        if (asNonEmptyString(item?.id)) sessions.push(item);
      }
      cursor = asNonEmptyString(response?.cursor?.next) ?? '';
      if (!cursor) break;
    }
    return sessions;
  };

  const loadSession = async (sessionId) => {
    let session;
    try {
      session = await createClient(null).session.get({ sessionID: sessionId });
    } catch (error) {
      if (error instanceof FeedError) throw error;
      throw isNotFoundError(error)
        ? new FeedError(404, 'session not found', 'session-not-found')
        : new FeedError(502, 'the session is unavailable', 'session-unavailable');
    }
    if (asNonEmptyString(session?.id) !== sessionId) {
      throw new FeedError(404, 'session not found', 'session-not-found');
    }
    return session;
  };

  /** A session the feed serves, or a 404 when it is not one. */
  const requireFeedSession = async (sessionId) => {
    const row = normalizeSessionRow(await loadSession(sessionId));
    if (row.parentID || row.time.archived || isArchivedSession(row.id)) {
      throw new FeedError(404, 'the session is not a feed card', 'not-a-feed-card');
    }
    return row;
  };

  /** The newest request and reply, the only conversation the prompt needs. */
  const loadUpdateContext = async (row) => {
    let page = null;
    try {
      page = await createClient(row.directory || null).message.list({
        sessionID: row.id,
        limit: MESSAGE_CONTEXT_PAGE_SIZE,
        order: 'desc',
      });
    } catch (error) {
      // The conversation is context, not the subject: an update built from the
      // work unit alone is still honest, so a failed read degrades instead of
      // failing the generation. It is logged because a failed read and a
      // session with no messages must not look the same in the logs.
      console.warn('[feed] message context read failed:', error?.message ?? error);
      return { latestRequest: '', latestReply: '' };
    }
    let latestRequest = '';
    let latestReply = '';
    for (const message of Array.isArray(page?.data) ? page.data : []) {
      // v2 records name the role `type`: user, assistant, or synthetic, which
      // is context attached to the next message rather than something either
      // side said. Reading `role` here found nothing and told the model every
      // session had no exchange.
      const role = asNonEmptyString(message?.type) ?? '';
      if (role !== 'user' && role !== 'assistant') continue;
      const text = messageText(message);
      if (!text) continue;
      if (!latestRequest && role === 'user') latestRequest = clip(text, UPDATE_CONTEXT_CHAR_LIMIT);
      if (!latestReply && role === 'assistant') latestReply = clip(text, UPDATE_CONTEXT_CHAR_LIMIT);
      if (latestRequest && latestReply) break;
    }
    return { latestRequest, latestReply };
  };

  const objectiveFor = async (row, goal) => {
    if (!goal) return '';
    if (goal.objective) return goal.objective;
    return asNonEmptyString(await readObjective(row.id)) ?? '';
  };

  const requireFeedStore = () => {
    if (!feedStore) {
      throw new FeedError(503, 'the feed store is unavailable', 'feed-store-unavailable');
    }
    return feedStore;
  };

  const asStoreError = (error) => {
    if (error instanceof FeedError) return error;
    console.warn('[feed] the card store failed:', error?.message ?? error);
    return new FeedError(503, 'the feed store is unavailable', 'feed-store-unavailable');
  };

  /** One card the feed holds, or a 404 when it is not visible. */
  const requireCard = async (cardId) => {
    const store = requireFeedStore();
    let entry;
    try {
      entry = store.readCards([cardId]).get(cardId);
    } catch (error) {
      throw asStoreError(error);
    }
    if (!entry) throw new FeedError(404, 'card not found', 'card-not-found');
    return entry;
  };

  /** A card whose attached session can post updates, list threads, and show pictures. */
  const requireWorkCard = (entry) => {
    if (entry.card.work !== true) {
      throw new FeedError(404, 'this card does not support that action', 'unsupported-card-action');
    }
    return entry;
  };

  /**
   * Posts written before the feed store existed live in session metadata. They
   * are imported once per card. A legacy post that was fresh when it was
   * imported keeps the revision it was judged against, so it does not force a
   * regeneration on the first look.
   */
  const legacyPostsFor = (row, goal) => {
    const posts = parseStoredPosts(row.metadata).slice(-MAX_STORED_POSTS);
    return posts.map((post) => ({
      ...post,
      sourceIdleAt: post.generatedAt >= row.time.idle ? row.time.idle : 0,
      sourceGoalId: goal?.id ?? null,
      goalUpdatedAt: goal && post.generatedAt >= goal.updatedAt ? goal.updatedAt : 0,
    }));
  };

  /** Work snapshots, carrying their legacy posts the first time the store sees them. */
  const workSnapshots = async (entries) => {
    const store = requireFeedStore();
    let imported;
    try {
      imported = store.readImportedCardIds();
    } catch (error) {
      throw asStoreError(error);
    }
    const snapshots = [];
    for (const entry of entries) {
      const objective = entry.goal ? await objectiveFor(entry.row, entry.goal) : '';
      const snapshot = cardSnapshotFor({ row: entry.row, goal: entry.goal, objectiveText: objective });
      snapshots.push(imported.has(entry.row.id)
        ? snapshot
        : { ...snapshot, legacyPosts: legacyPostsFor(entry.row, entry.goal) });
    }
    return snapshots;
  };

  const syncAll = (snapshots) => {
    const store = requireFeedStore();
    try {
      store.syncCards(snapshots, { hideMissing: true });
    } catch (error) {
      throw asStoreError(error);
    }
  };

  const orderStoredCards = (snapshots) => {
    const store = requireFeedStore();
    let stored;
    try {
      stored = store.readCards(snapshots.map((snapshot) => snapshot.id));
    } catch (error) {
      throw asStoreError(error);
    }
    const entries = snapshots.map((snapshot) => stored.get(snapshot.id)).filter(Boolean);
    const groups = { questions: [], answers: [], records: [], sessions: [] };
    for (const entry of entries) {
      // A card's group only decides its eligibility cap; every group shares the
      // same chronological order after that.
      if (entry.card.formId) groups.questions.push(entry);
      else if (entry.card.replyTo) groups.answers.push(entry);
      else if (cardDescriptor(entry.card) === 'record') groups.records.push(entry);
      else groups.sessions.push(entry);
    }
    return orderCardsNewestFirst(groups).map(cardFor);
  };

  /** One pass: reconcile every card into the store, then read the ordered list. */
  const writeCardList = (snapshots) => {
    syncAll(snapshots);
    return orderStoredCards(snapshots);
  };

  const previewCardSnapshots = async () => {
    const store = requireFeedStore();
    let synced = false;
    if (supabasePreviewSync?.syncIntoStore) {
      try {
        const result = await supabasePreviewSync.syncIntoStore(store);
        synced = result?.ok === true;
      } catch (error) {
        console.warn('[feed] supabase preview sync failed:', error?.message ?? error);
      }
    }
    let rows = [];
    try {
      if (typeof store.readPreviewCards === 'function') {
        rows = store.readPreviewCards();
        // When sync did not run or failed (e.g. unconfigured dev server or
        // transient Supabase error), keep previously stored preview cards
        // visible even if another process hid them.
        if (!synced && rows.length === 0) {
          rows = store.readPreviewCards({ includeHidden: true });
        }
      }
    } catch (error) {
      throw asStoreError(error);
    }
    return rows.map(({ card }) => ({
      id: card.id,
      work: false,
      labelKey: card.labelKey ?? 'feed.preview.kicker',
      askable: false,
      replyTo: '',
      sourceSessionId: '',
      sources: [],
      sourceGoalId: null,
      sessionTitle: '',
      title: card.title || 'Preview',
      directoryLabel: card.directoryLabel || '',
      goalStatus: null,
      objectiveExcerpt: '',
      body: card.body || '',
      answerComment: '',
      issue: card.issue,
      formId: null,
      fingerprint: card.fingerprint || '',
      createdAt: card.createdAt || 0,
      sourceUpdatedAt: card.sourceUpdatedAt || card.preview?.updatedAt || 0,
      sourceIdleAt: 0,
      goalUpdatedAt: 0,
      preview: card.preview,
    }));
  };

  /** Everything one reading of the feed is composed from. */
  const composeSnapshots = async () => {
    const sessions = await listAllSessions();
    const archived = readArchivedIds();
    const composed = composeCards({ sessions, archived, now: now() });
    const work = await workSnapshots(composed);
    const side = await sideCardSnapshots({ sessions, archived });
    const previews = await previewCardSnapshots();
    return [...work, ...side.questions, ...side.delegated, ...side.ideas, ...side.answers, ...previews];
  };

  /** A new pass, returned whole for the flows that place a card in view. */
  const getCardsPass = async () => {
    const snapshots = await composeSnapshots();
    return passStore.full({ buildCards: () => writeCardList(snapshots) });
  };

  /** One page of the pass a cursor names, or the first page of a new one. */
  const getCardsPage = async ({ cursor } = {}) => passStore.page({
    cursor,
    buildCards: async () => {
      const snapshots = await composeSnapshots();
      return writeCardList(snapshots);
    },
  });

  const wirePost = (post) => ({
    id: post.id,
    text: post.text,
    generatedAt: post.generatedAt,
    parentId: post.parentId,
  });

  const runUpdateGeneration = async (sessionId, { force = false } = {}) => {
    const row = await requireFeedSession(sessionId);
    const goal = normalizeGoal(row.metadata);
    const store = requireFeedStore();
    const objective = goal ? await objectiveFor(row, goal) : '';
    const snapshot = cardSnapshotFor({ row, goal, objectiveText: objective });

    let stored;
    try {
      store.syncCards([{ ...snapshot, legacyPosts: legacyPostsFor(row, goal) }]);
      stored = store.readPosts(sessionId);
    } catch (error) {
      throw asStoreError(error);
    }

    const latest = stored.length > 0 ? stored[stored.length - 1] : null;
    if (!force && latest && isPostFresh({ post: latest, card: snapshot })) {
      return { posts: stored.slice(-MAX_CARD_POSTS).map(wirePost), cached: true };
    }

    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const described = await describeSmallModel({ directory: row.directory || undefined });
    if (!described) {
      throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    }
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }
    // A local model server keeps one prompt cache per slot. Writing the update
    // on the session's own model would evict that cache and make the session's
    // next turn reprocess its whole history, so the update waits — the same
    // rule session assist follows.
    const sessionModel = row.model;
    if (described.localEndpoint && isPlainObject(sessionModel)
      && described.providerID === sessionModel.providerID
      && described.modelID === sessionModel.id) {
      throw new FeedError(409, 'the session model is in use', 'feed-deferred');
    }

    const context = await loadUpdateContext(row);
    const callAt = now();
    const result = await recordModelCall({
      store,
      kind: 'update',
      groupId: `update-${sessionId}-${callAt.toString(36)}`,
      cardId: sessionId,
      sessionId,
      label: row.title,
      now,
    }, (onRequest) => generateSmallModelText({
      system: buildUpdateSystemPrompt(),
      prompt: buildUpdatePrompt({
        title: row.title,
        objective,
        projectLabel: directoryLabel(row.directory),
        latestRequest: context.latestRequest,
        latestReply: context.latestReply,
        previousPost: latest?.text ?? '',
      }),
      maxOutputTokens: UPDATE_MAX_OUTPUT_TOKENS,
      directory: row.directory || undefined,
      onRequest,
    }));

    const text = clip(asNonEmptyString(result?.text) ?? '', UPDATE_TEXT_CHAR_LIMIT);
    if (!text) throw new FeedError(502, 'the update came back empty', 'feed-generation-failed');
    const generatedAt = now();
    // A post is fixed once written: the new one joins the history and points
    // at the post it followed, and nothing already posted is touched.
    const post = {
      id: nextPostId(generatedAt, stored),
      text,
      generatedAt,
      parentId: latest?.id ?? null,
      sourceIdleAt: row.time.idle,
      sourceGoalId: goal?.id ?? null,
      goalUpdatedAt: goal?.updatedAt ?? 0,
    };
    const kept = [...stored, post].slice(-MAX_STORED_POSTS);
    try {
      store.appendPost(sessionId, post);
    } catch (error) {
      // The caller keeps the post it paid for; the next look regenerates it.
      console.warn('[feed] could not store the update:', error?.message ?? error);
    }
    return { posts: kept.slice(-MAX_CARD_POSTS).map(wirePost), cached: false };
  };

  const pickThreadIds = (rawText, candidateById) => {
    let parsed = null;
    try {
      parsed = JSON.parse(String(rawText ?? ''));
    } catch {
      parsed = null;
    }
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.ids) ? parsed.ids : []);
    const picked = [];
    for (const entry of list) {
      const id = asNonEmptyString(entry);
      if (!id || picked.includes(id) || !candidateById.has(id)) continue;
      picked.push(id);
      if (picked.length >= THREAD_LIMIT) break;
    }
    return picked;
  };

  const runThreadGeneration = async (sessionId) => {
    const sessions = await listAllSessions();
    const archived = readArchivedIds();
    const subject = sessions.find((item) => item.id === sessionId);
    if (!subject) throw new FeedError(404, 'session not found', 'session-not-found');
    const subjectRow = normalizeSessionRow(subject);
    if (subjectRow.parentID || subjectRow.time.archived || isArchivedSession(subjectRow.id)) {
      throw new FeedError(404, 'the session is not a feed card', 'not-a-feed-card');
    }

    const candidates = buildThreadCandidates({ sessions, archived, subjectId: sessionId });
    const candidateById = new Map(candidates.map((candidate) => [candidate.sessionId, candidate]));
    // The comment heads and the replies are read from the related sessions
    // themselves, so the directory has to travel with the selection.
    const directoryById = new Map();
    for (const session of sessions) {
      const row = normalizeSessionRow(session);
      if (row.id) directoryById.set(row.id, row.directory);
    }
    const goal = normalizeGoal(subjectRow.metadata);
    // The subject's identity is its goal while it has one, otherwise its title;
    // the candidate fingerprint captures every other session that could make
    // the answer different.
    const subjectKey = goal ? `${goal.id}:${goal.updatedAt}` : subjectRow.title;
    const candidateKey = hashString(candidates.map((candidate) => `${candidate.sessionId}:${candidate.title}`).join('\n'));
    const cacheKey = `${subjectKey}::${candidateKey}`;

    const cached = threadCache.get(sessionId);
    if (cached && cached.key === cacheKey) return { threads: cached.threads, cached: true };

    const { generateSmallModelText } = await getSmallModelService();
    const callAt = now();
    const result = await recordModelCall({
      store: feedStore,
      kind: 'threads',
      groupId: `threads-${sessionId}-${callAt.toString(36)}`,
      cardId: sessionId,
      sessionId,
      label: subjectRow.title,
      now,
    }, async (onRequest) => generateSmallModelText({
      system: buildThreadsSystemPrompt({ limit: THREAD_LIMIT }),
      prompt: buildThreadsPrompt({
        subject: {
          id: subjectRow.id,
          title: subjectRow.title,
          projectLabel: directoryLabel(subjectRow.directory),
          objective: await objectiveFor(subjectRow, goal),
        },
        candidates,
      }),
      responseSchema: THREADS_RESPONSE_SCHEMA,
      maxOutputTokens: THREAD_MAX_OUTPUT_TOKENS,
      directory: subjectRow.directory || undefined,
      onRequest,
    }));

    const threads = [];
    for (const id of pickThreadIds(result?.text, candidateById)) {
      const candidate = candidateById.get(id);
      const head = await loadThreadHead(id, directoryById.get(id) ?? '');
      // A thread leads with the user's comment. A session without one has no
      // comment to show, so it does not become a thread at all.
      if (!head) continue;
      threads.push({ ...candidate, head });
    }
    threadCache.set(sessionId, { key: cacheKey, threads, directoryById });
    while (threadCache.size > THREAD_CACHE_LIMIT) {
      const oldest = threadCache.keys().next().value;
      if (oldest === undefined || oldest === sessionId) break;
      threadCache.delete(oldest);
    }
    return { threads, cached: false };
  };

  /** The comment a related session leads with: its newest request. */
  const loadThreadHead = async (sessionId, directory) => {
    let page = null;
    try {
      page = await createClient(directory || null).message.list({
        sessionID: sessionId,
        limit: MESSAGE_CONTEXT_PAGE_SIZE,
        order: 'desc',
      });
    } catch (error) {
      console.warn('[feed] thread head read failed:', error?.message ?? error);
      return '';
    }
    for (const message of Array.isArray(page?.data) ? page.data : []) {
      if ((asNonEmptyString(message?.type) ?? '') !== 'user') continue;
      const text = messageText(message);
      if (text) return clip(text, THREAD_HEAD_CHAR_LIMIT);
    }
    return '';
  };

  /** The agent text that followed that request, oldest first. */
  const loadThreadWork = async (sessionId, directory) => {
    let page = null;
    try {
      page = await createClient(directory || null).message.list({
        sessionID: sessionId,
        limit: MESSAGE_CONTEXT_PAGE_SIZE,
        order: 'desc',
      });
    } catch (error) {
      console.warn('[feed] thread exchange read failed:', error?.message ?? error);
      return '';
    }
    const parts = [];
    for (const message of Array.isArray(page?.data) ? page.data : []) {
      const type = asNonEmptyString(message?.type) ?? '';
      // The head request closes the exchange being recapped.
      if (type === 'user') break;
      if (type !== 'assistant') continue;
      const text = messageText(message);
      if (text) parts.push(text);
    }
    return clip(parts.reverse().join('\n\n').trim(), THREAD_WORK_CHAR_LIMIT);
  };

  // --- card media -----------------------------------------------------------

  const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
  const MEDIA_STRING_SCAN_LIMIT = 4000;
  const MEDIA_CANDIDATE_LIMIT = 24;
  // Pictures are rarer than messages and often sit a turn or two back, so the
  // media scan reads deeper than the update's context window.
  const MEDIA_MESSAGE_LIMIT = 120;

  /** A path under a directory, lexically; symlinks are resolved before use. */
  const isInside = (candidate, root) => {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };

  /** The image references in one bounded string: markdown images and bare paths. */
  const pushImageSources = (value, output) => {
    const text = asNonEmptyString(value);
    if (!text || output.length >= MEDIA_CANDIDATE_LIMIT) return;
    const bounded = text.slice(0, MEDIA_STRING_SCAN_LIMIT);
    for (const match of bounded.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) output.push(match[1]);
    for (const match of bounded.matchAll(/(?:file:\/\/)?((?:\/|\.{1,2}\/)[^\s"'`<>()[\]{}]+\.(?:png|jpe?g|webp|gif))/gi)) {
      output.push(match[1]);
    }
  };

  /**
   * The image references a session left behind, newest first. Only what the
   * conversation itself names: markdown images in text, image paths in tool
   * output, and file parts. Nothing is guessed from the filesystem.
   */
  const collectImageSources = (messages) => {
    const sources = [];
    for (const message of Array.isArray(messages) ? messages : []) {
      const parts = Array.isArray(message?.content) ? message.content : [];
      for (const part of parts) {
        const type = asNonEmptyString(part?.type) ?? '';
        if (type === 'text') {
          pushImageSources(part?.text, sources);
        } else if (type === 'tool') {
          const state = isPlainObject(part?.state) ? part.state : null;
          pushImageSources(state?.output, sources);
          pushImageSources(state?.title, sources);
          if (isPlainObject(state?.input)) {
            pushImageSources(state.input.path, sources);
            pushImageSources(state.input.filePath, sources);
            pushImageSources(state.input.file_path, sources);
          }
        } else if (type === 'file') {
          pushImageSources(part?.filename, sources);
          pushImageSources(part?.url, sources);
        }
        if (sources.length >= MEDIA_CANDIDATE_LIMIT) return sources;
      }
    }
    return sources;
  };

  /** A source that resolves to a real image inside the session directory. */
  const resolveImage = async (source, root, lexicalRoot) => {
    let decoded = String(source ?? '');
    try {
      decoded = decodeURI(decoded);
    } catch {
      // A malformed escape still gets a chance as the raw string.
    }
    const withoutScheme = decoded.startsWith('file://') ? decoded.slice('file://'.length) : decoded;
    const cleaned = withoutScheme.split('#')[0].split('?')[0].trim();
    if (!cleaned) return null;
    const candidate = path.isAbsolute(cleaned) ? cleaned : path.resolve(lexicalRoot, cleaned);
    // A lexical prefix is only a cheap reject: the canonical check below is the
    // boundary. Both forms are accepted because a message may name the symlinked
    // path while the root resolved to its target.
    if (!isInside(candidate, lexicalRoot) && !isInside(candidate, root)) return null;
    if (!IMAGE_EXTENSIONS.has(path.extname(candidate).toLowerCase())) return null;
    try {
      const canonical = await fs.realpath(candidate);
      if (!isInside(canonical, root)) return null;
      const stats = await fs.stat(canonical);
      if (!stats.isFile() || stats.size === 0) return null;
      return canonical;
    } catch {
      return null;
    }
  };

  /**
   * The card's picture, when the session produced one. Scanned on demand for
   * the card in front, because a workspace-wide scan on every feed load would
   * read every session's messages.
   */
  const runMediaLookup = async (cardId) => {
    const entry = requireWorkCard(await requireCard(cardId));
    const row = await requireFeedSession(entry.card.sourceSessionId);
    const cached = mediaCache.get(cardId);
    if (cached && cached.updated === row.time.updated) {
      return { media: cached.path ? { path: cached.path } : null };
    }

    let page = null;
    try {
      page = await createClient(row.directory || null).message.list({
        sessionID: row.id,
        limit: MEDIA_MESSAGE_LIMIT,
        order: 'desc',
      });
    } catch {
      throw new FeedError(502, 'the session messages are unavailable', 'session-unavailable');
    }

    // The root is canonicalized too: on macOS /var is a symlink to
    // /private/var, and comparing a canonical file against a lexical root
    // would reject every image in such a project.
    let root = '';
    let lexicalRoot = '';
    if (row.directory) {
      lexicalRoot = path.resolve(row.directory);
      try {
        root = await fs.realpath(lexicalRoot);
      } catch {
        root = lexicalRoot;
      }
    }
    let mediaPath = null;
    if (root) {
      for (const source of collectImageSources(page?.data)) {
        mediaPath = await resolveImage(source, root, lexicalRoot);
        if (mediaPath) break;
      }
    }
    mediaCache.set(cardId, { updated: row.time.updated, path: mediaPath });
    while (mediaCache.size > THREAD_CACHE_LIMIT) {
      const oldest = mediaCache.keys().next().value;
      if (oldest === undefined || oldest === cardId) break;
      mediaCache.delete(oldest);
    }
    return { media: mediaPath ? { path: mediaPath } : null };
  };

  // --- comments -------------------------------------------------------------

  const COMMENT_TEXT_LIMIT = 4000;
  const COMMENT_MESSAGE_LIMIT = 30;
  const COMMENT_MESSAGE_CHAR_LIMIT = 2000;
  /** How many of the sheet's messages are kept for the answer card to read. */
  const ANSWER_COMMENT_MESSAGES = 8;
  /**
   * A transcript message may carry a timestamp a moment behind the comment
   * that caused it; this slack keeps the two sides on one timeline.
   */
  const COMMENT_CLOCK_SLACK_MS = 2_000;

  /** Whether the newest record shows a turn still in progress. */
  const isRunningRows = (rows) => {
    const newest = Array.isArray(rows) ? rows[0] : null;
    if (!newest) return false;
    const type = asNonEmptyString(newest?.type) ?? '';
    if (type === 'user') return true;
    if (type !== 'assistant') return false;
    const completed = Number(newest?.time?.completed) > 0;
    return !(newest?.finish === 'stop' && completed && !newest?.error);
  };

  const isSessionRunning = async (client, sessionId) => {
    try {
      const page = await client.message.list({ sessionID: sessionId, limit: 5, order: 'desc' });
      return isRunningRows(page?.data);
    } catch {
      // A read that fails must not be mistaken for "idle": refusing the send is
      // recoverable, sending into a running turn is not.
      return true;
    }
  };

  /**
   * Comment ids are unique per card: the wall time plus a process counter, so
   * a comment and its reply written in the same millisecond still differ.
   */
  let commentSeq = 0;
  const nextCommentId = (at) => `cmt-${at.toString(36)}-${(++commentSeq).toString(36)}`;

  /** The card's comment thread. A failed write is logged, never fatal: the
   * comment was delivered, and the caller is already holding its outcome. */
  const appendCommentRows = (cardId, rows) => {
    try {
      requireFeedStore().appendComments(cardId, rows);
    } catch (error) {
      console.warn('[feed] could not store the comments:', error?.message ?? error);
    }
  };

  /** The card's stored comment rows, oldest first. */
  const storedCommentRows = (cardId) => {
    try {
      return requireFeedStore().readComments(cardId);
    } catch (error) {
      throw asStoreError(error);
    }
  };

  /** One transcript page, oldest first, with the running flag. */
  const readTranscript = async (targetSessionId, directory) => {
    const client = createClient(directory || null);
    let page = null;
    try {
      page = await client.message.list({
        sessionID: targetSessionId,
        limit: COMMENT_MESSAGE_LIMIT,
        order: 'desc',
      });
    } catch {
      throw new FeedError(502, 'the conversation is unavailable', 'session-unavailable');
    }
    const messages = [];
    for (const message of Array.isArray(page?.data) ? page.data : []) {
      const role = asNonEmptyString(message?.type) ?? '';
      if (role !== 'user' && role !== 'assistant') continue;
      const text = clip(messageText(message), COMMENT_MESSAGE_CHAR_LIMIT);
      if (!text) continue;
      messages.push({
        id: asNonEmptyString(message?.id) ?? '',
        role,
        text,
        at: Number(message?.time?.created) || 0,
      });
    }
    // The page is newest first; the sheet reads like a conversation.
    messages.reverse();
    return { messages, running: isRunningRows(page?.data) };
  };

  /**
   * The transcript messages that answer a stored ask: everything that came at
   * or after the ask it follows. A message before the first stored ask belongs
   * to the session's own work, and the comment section is not where that reads.
   * The ask itself is in both places, so the transcript copy drops out.
   */
  const transcriptReplies = (rows, messages) => {
    const asks = rows.filter((row) => row.role === 'user' && row.outcome === 'asked');
    if (asks.length === 0) return [];
    const loggedIds = new Set(asks.map((row) => row.messageId).filter(Boolean));
    const replies = [];
    for (const message of messages) {
      let ask = null;
      for (let index = asks.length - 1; index >= 0; index -= 1) {
        const candidate = asks[index];
        if (message.at >= candidate.at - COMMENT_CLOCK_SLACK_MS) {
          ask = candidate;
          break;
        }
      }
      if (!ask) continue;
      if (message.id && loggedIds.has(message.id)) continue;
      if (!ask.messageId && message.role === 'user'
        && message.text === ask.text
        && message.at >= ask.at - COMMENT_CLOCK_SLACK_MS) continue;
      replies.push(message);
    }
    return replies;
  };

  /**
   * The card's comment log as the sheet reads it: only the card's own comments,
   * oldest first, plus `running` from the session behind the card. A comment's
   * outcome is provenance, not content: the session's reply text never renders
   * as a comment. `running` needs only the session's newest records, not its
   * conversation.
   */
  const cardCommentLog = async (cardId, targetSessionId, directory) => {
    const rows = storedCommentRows(cardId);
    // The asked comment's provenance names the session the comment ran in,
    // which is the only session material the sheet itself carries.
    const askedIds = new Set(
      rows.filter((row) => row.outcome === 'asked' && row.targetSessionId)
        .map((row) => row.targetSessionId),
    );
    const titleBySession = new Map();
    for (const sessionId of askedIds) {
      try {
        const session = await createClient(null).session.get({ sessionID: sessionId });
        const title = asNonEmptyString(session?.title);
        if (title) titleBySession.set(sessionId, title);
      } catch {
        // A gone session drops its provenance title; the comment stays.
      }
    }
    const messages = rows.map((row) => ({
      id: row.id,
      role: row.role,
      text: row.text,
      at: row.at,
      askedIn: row.outcome === 'asked' && row.targetSessionId
        ? {
          sessionId: row.targetSessionId,
          title: titleBySession.get(row.targetSessionId) ?? row.targetSessionId,
        }
        : null,
    }));
    const latestAsked = rows.filter((row) => row.outcome === 'asked' && row.targetSessionId).at(-1);
    const runningSessionId = latestAsked?.targetSessionId || targetSessionId;
    const client = createClient(runningSessionId === targetSessionId ? (directory || null) : null);
    let running = false;
    try {
      const page = await client.message.list({
        sessionID: runningSessionId,
        limit: 5,
        order: 'desc',
      });
      running = isRunningRows(page?.data);
    } catch {
      // A failed probe says nothing about the log, which is intact: the sheet
      // still opens, and a settled turn is the honest read.
      running = false;
    }
    return { messages, running };
  };

  /**
   * The log plus what the session added after the comments that ran in it.
   * Context for the answer prompt, never the sheet's content.
   */
  const cardConversation = async (cardId, targetSessionId, directory) => {
    const rows = storedCommentRows(cardId);
    const transcript = await readTranscript(targetSessionId, directory);
    const messages = [
      ...rows.map((row) => ({ id: row.id, role: row.role, text: row.text, at: row.at })),
      ...transcriptReplies(rows, transcript.messages),
    ].sort((left, right) => left.at - right.at);
    return { messages, running: transcript.running };
  };

  /** What the reading and the answer may see of a card: its own facets and the
   * newest post of the session behind it. */
  const cardContextFor = (entry) => {
    const latest = entry.posts.at(-1) ?? null;
    const fresh = latest && isPostFresh({ post: latest, card: entry.card });
    return {
      kind: cardDescriptor(entry.card),
      title: entry.card.title,
      body: entry.card.body || entry.card.objectiveExcerpt,
      update: fresh ? latest.text : '',
      projectLabel: entry.card.directoryLabel,
      sessionId: entry.card.sourceSessionId,
      issues: entry.card.issue ? [entry.card.issue] : [],
      preview: entry.card.preview ?? null,
    };
  };

  const readComments = async (cardId) => {
    const entry = await requireCard(cardId);
    // A card with no session of its own only hits the session store when
    // one of its comments spun up an agent session.
    if (!entry.card.sourceSessionId) {
      const rows = storedCommentRows(cardId);
      const askedRows = rows.filter((row) => row.outcome === 'asked' && row.targetSessionId);
      if (askedRows.length === 0) {
        return {
          messages: rows.map((row) => ({ id: row.id, role: row.role, text: row.text, at: row.at })),
          running: false,
        };
      }
      const titleBySession = new Map();
      for (const row of askedRows) {
        if (titleBySession.has(row.targetSessionId)) continue;
        try {
          const session = await createClient(null).session.get({ sessionID: row.targetSessionId });
          const title = asNonEmptyString(session?.title);
          if (title) titleBySession.set(row.targetSessionId, title);
        } catch {
          // A gone session drops its provenance title; the comment stays.
        }
      }
      const latestAsked = askedRows[askedRows.length - 1];
      let running = false;
      try {
        const page = await createClient(null).message.list({
          sessionID: latestAsked.targetSessionId,
          limit: 5,
          order: 'desc',
        });
        running = isRunningRows(page?.data);
      } catch {
        running = false;
      }
      return {
        messages: rows.map((row) => ({
          id: row.id,
          role: row.role,
          text: row.text,
          at: row.at,
          ...(row.outcome === 'asked' && row.targetSessionId
            ? {
              askedIn: {
                sessionId: row.targetSessionId,
                title: titleBySession.get(row.targetSessionId) ?? row.targetSessionId,
              },
            }
            : {}),
        })),
        running,
      };
    }
    const row = await requireFeedSession(entry.card.sourceSessionId);
    const conversation = await cardCommentLog(cardId, row.id, row.directory);
    return { ...conversation };
  };

  /** One small-model call reading the comment and the card it sits on. */
  const runIntentReading = async ({ comment, card, directory, groupId, cardId, sessionId, label }) => {
    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const described = await describeSmallModel({ directory });
    if (!described) throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }
    const bounded = clip(comment, INTENT_TEXT_CHAR_LIMIT);
    const result = await recordModelCall({
      store: feedStore,
      kind: 'intent',
      groupId,
      cardId,
      sessionId,
      commentId: groupId,
      label,
      now,
    }, (onRequest) => generateSmallModelText({
      system: buildIntentSystemPrompt({ cardKind: card.kind }),
      prompt: buildIntentPrompt({ comment: bounded, card }),
      responseSchema: INTENT_RESPONSE_SCHEMA,
      maxOutputTokens: 160,
      directory,
      onRequest,
    }));
    // An unreadable answer is not a failure: the answer path touches nothing,
    // and it is the safe side to fall back to.
    return parseIntent(result?.text) ?? { action: 'answer', depth: 0, reading: '', confidence: 0 };
  };

  /** The comments already on this card, so the answer can read the exchange.
   * History is context: a failed read degrades to the comment alone. */
  const readCommentHistory = async (cardId, sessionId, directory) => {
    try {
      const { messages } = await cardConversation(cardId, sessionId, directory);
      return messages.slice(-ANSWER_COMMENT_MESSAGES)
        .map((message) => `${message.role}: ${clip(message.text, ANSWER_HEAD_CHAR_LIMIT)}`)
        .join('\n\n');
    } catch (error) {
      console.warn('[feed] comment history read failed:', error?.message ?? error);
      return '';
    }
  };

  /**
   * The related sessions and, when the reading asked to go deeper, what each
   * one most recently did. The thread generation is the same bounded, cached
   * call the comment sheet makes; a comment that stays at depth 0 reads none of
   * it, and a card whose threads cannot be found still answers from the card.
   */
  const readAnswerThreads = async (sessionId, depth) => {
    let threads = [];
    try {
      ({ threads } = await runThreadGeneration(sessionId));
    } catch {
      return [];
    }
    const directoryById = threadCache.get(sessionId)?.directoryById ?? new Map();
    const bounded = threads.slice(0, ANSWER_SESSION_LIMIT);
    return Promise.all(bounded.map(async (thread) => ({
      sessionId: thread.sessionId,
      title: thread.title,
      projectLabel: thread.directoryLabel,
      head: thread.head,
      work: depth >= 2 ? await loadThreadWork(thread.sessionId, directoryById.get(thread.sessionId) ?? '') : '',
    })));
  };

  /**
   * One reply, written by the small model from the exchange so far and the
   * card it sits on. The text comes back clamped and non-empty, or the call
   * fails: a half-readable reply is not a reply.
   */
  const generateAnswerText = async ({ comment, history, intent, card, threads, directory, groupId, cardId, sessionId, label }) => {
    const { generateSmallModelText } = await getSmallModelService();
    const result = await recordModelCall({
      store: feedStore,
      kind: 'answer',
      groupId,
      cardId,
      sessionId,
      commentId: groupId,
      label,
      now,
    }, (onRequest) => generateSmallModelText({
      system: buildAnswerSystemPrompt(),
      prompt: buildAnswerPrompt({
        comment: history ? `${history}\n\nuser: ${clip(comment, ANSWER_COMMENT_CHAR_LIMIT)}` : clip(comment, ANSWER_COMMENT_CHAR_LIMIT),
        reading: clip(intent.reading, INTENT_READING_CHAR_LIMIT),
        card,
        threads,
      }),
      responseSchema: ANSWER_RESPONSE_SCHEMA,
      maxOutputTokens: ANSWER_MAX_OUTPUT_TOKENS,
      directory,
      onRequest,
    }));
    let parsed = null;
    try {
      parsed = JSON.parse(String(result?.text ?? ''));
    } catch {
      parsed = null;
    }
    const answerText = clip(asNonEmptyString(parsed?.text) ?? '', ANSWER_TEXT_CHAR_LIMIT).trim();
    if (!answerText) throw new FeedError(502, 'the reply came back unreadable', 'feed-generation-failed');
    return answerText;
  };

  /**
   * Serves a comment without touching a session: reads the card, reads the
   * related sessions the reading asked for, writes one reply, and puts it in
   * the feed. Nothing here prompts a session, so a comment read as "answer"
   * cannot edit anything.
   */
  const runAnswer = async (cardId, { text, intent, card, row, describe, startedAt, commentId }) => {
    if (!answerStore) throw new FeedError(500, 'answers are unavailable', 'answers-unavailable');
    const threads = intent.depth > 0 ? await readAnswerThreads(cardId, intent.depth) : [];
    // The same deferral rule as every other generation: a local server keeps
    // one prompt cache per slot, and this call would evict the session's own.
    if (describe.localEndpoint && isPlainObject(row.model)
      && describe.providerID === row.model.providerID
      && describe.modelID === row.model.id) {
      throw new FeedError(409, 'the session model is in use', 'feed-deferred');
    }

    const history = await readCommentHistory(cardId, row.id, row.directory);
    const answerText = await generateAnswerText({
      comment: text,
      history,
      intent,
      card,
      threads,
      directory: row.directory || undefined,
      groupId: commentId,
      cardId,
      sessionId: row.id,
      label: card.title,
    });
    // Only the sessions the reply actually read may be linked; anything else is
    // the model inventing a target.
    const replyText = validateSessionLinks(answerText, [row.id, ...threads.map((thread) => thread.sessionId)]);

    const id = `answer-${hashString(`${cardId}|${text}|${startedAt}`)}`;
    const stored = await answerStore.add({
      id,
      cardId,
      commentId: `${id}:comment`,
      comment: clip(text, ANSWER_COMMENT_CHAR_LIMIT),
      text: replyText,
      depth: intent.depth,
      sourceSessionIds: threads.map((thread) => thread.sessionId),
      createdAt: startedAt,
    });
    if (!stored) throw new FeedError(502, 'the reply could not be stored', 'feed-generation-failed');
    // The log mirrors the exchange so the sheet reads it as one thread.
    appendCommentRows(cardId, [
      {
        id: commentId,
        role: 'user',
        text: clip(text, ANSWER_COMMENT_CHAR_LIMIT),
        at: startedAt,
        outcome: 'answered',
        targetSessionId: row.id,
        answerId: id,
      },
      { id: nextCommentId(startedAt), role: 'assistant', text: replyText, at: startedAt + 1, answerId: id },
    ]);
    const page = await getCardsPass();
    return { action: 'answer', cards: page.cards, nextCursor: page.nextCursor };
  };

  /**
   * One comment, read once and served. `ask` keeps the only path that can touch
   * the user's work; everything else is answered and touches nothing. The
   * reading and the answer are two small-model calls, and nothing runs after
   * the response. A delivered comment joins the card's log with the outcome;
   * a failed one does not, so a retry cannot double it.
   */
  const runComment = async (cardId, body) => {
    const text = clip(asNonEmptyString(body?.text) ?? '', COMMENT_TEXT_LIMIT).trim();
    if (!text) throw new FeedError(400, 'a comment is required', 'comment-required');
    const mode = asNonEmptyString(body?.mode) ?? '';
    const entry = await requireCard(cardId);
    // The id is minted before the first model call, so a failed model call has
    // its own trace group even though the comment itself is not in the log yet.
    // Nothing is written to the comment log until the outcome is known.
    const at = now();
    const commentId = nextCommentId(at);

    if (mode === 'agent') {
      return runAgentSpinUp(cardId, { text, entry, at, commentId });
    }

    if (mode === 'chat') {
      const card = cardContextFor(entry);
      if (entry.card.sourceSessionId) {
        let row = null;
        try {
          row = await requireFeedSession(entry.card.sourceSessionId);
        } catch {
          row = null;
        }
        if (row) {
          const { describeSmallModel } = await getSmallModelService();
          const described = await describeSmallModel({ directory: row.directory || undefined });
          if (!described) throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
          if (described.hasLogin === false) {
            throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
          }
          return runCardAnswer(cardId, {
            text,
            intent: { action: 'answer', depth: 0, reading: '' },
            card,
            row,
            described,
            startedAt: at,
            commentId,
          });
        }
      }
      return runDetachedAnswer(cardId, { text, startedAt: at, commentId, skipIntent: true });
    }

    // A card its writer marked not askable, or one with no session to run in,
    // is answered from its own material: nothing here prompts a session.
    if (!entry.card.sourceSessionId || !entry.card.askable) {
      return runDetachedAnswer(cardId, { text, startedAt: at, commentId });
    }

    const row = await requireFeedSession(entry.card.sourceSessionId);
    const card = cardContextFor(entry);
    const { describeSmallModel } = await getSmallModelService();
    const described = await describeSmallModel({ directory: row.directory || undefined });
    if (!described) throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }
    const intent = await runIntentReading({
      comment: text,
      card,
      directory: row.directory || undefined,
      groupId: commentId,
      cardId,
      sessionId: row.id,
      label: entry.card.title,
    });
    if (intent.action === 'ask') {
      const result = await runAsk(cardId, { text, target: { targetSessionId: row.id, directory: row.directory } });
      appendCommentRows(cardId, [{
        id: commentId,
        role: 'user',
        text,
        at,
        outcome: 'asked',
        targetSessionId: row.id,
        messageId: result.messageId,
      }]);
      return result;
    }
    // A work card's reply becomes a card of its own; a suggestion or a question
    // keeps its answer in its own sheet.
    if (entry.card.work) {
      return runAnswer(cardId, { text, intent, card, row, describe: described, startedAt: at, commentId });
    }
    return runCardAnswer(cardId, { text, intent, card, row, described, startedAt: at, commentId });
  };

  /** The card's reply when it stays in the sheet: one answer from the card and
   * its session, stored as a comment row. */
  const runCardAnswer = async (cardId, { text, intent, card, row, described, startedAt, commentId }) => {
    // The same deferral rule as every other generation: a local server keeps
    // one prompt cache per slot, and this call would evict the session's own.
    if (described.localEndpoint && isPlainObject(row.model)
      && described.providerID === row.model.providerID
      && described.modelID === row.model.id) {
      throw new FeedError(409, 'the session model is in use', 'feed-deferred');
    }
    let history = '';
    try {
      history = storedCommentRows(cardId).slice(-ANSWER_COMMENT_MESSAGES)
        .map((comment) => `${comment.role}: ${clip(comment.text, ANSWER_HEAD_CHAR_LIMIT)}`)
        .join('\n\n');
    } catch (error) {
      console.warn('[feed] comment history read failed:', error?.message ?? error);
    }
    const answerText = await generateAnswerText({
      comment: text,
      history,
      intent,
      card,
      threads: [],
      directory: row.directory || undefined,
      groupId: commentId,
      cardId,
      sessionId: row.id,
      label: card.title,
    });
    const replyText = validateSessionLinks(answerText, [row.id]);
    appendCommentRows(cardId, [
      {
        id: commentId,
        role: 'user',
        text: clip(text, ANSWER_COMMENT_CHAR_LIMIT),
        at: startedAt,
        outcome: 'answered',
        targetSessionId: row.id,
      },
      { id: nextCommentId(startedAt), role: 'assistant', text: replyText, at: startedAt + 1 },
    ]);
    // No reply card: the sheet polls once and the stored row is already there.
    return { action: 'answer' };
  };

  /** A detached answer: one reply written from the card and its comment log,
   * without touching any session. Even a comment that plainly asks for work is
   * answered here, because the card owns no session, or its writer chose not to
   * let one run. */
  const runDetachedAnswer = async (cardId, { text, startedAt, commentId, skipIntent = false }) => {
    const entry = await requireCard(cardId);
    const { describeSmallModel } = await getSmallModelService();
    const described = await describeSmallModel();
    if (!described) throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }
    const card = cardContextFor(entry);
    const intent = skipIntent
      ? { action: 'answer', depth: 0, reading: '' }
      : await runIntentReading({
        comment: text,
        card,
        directory: undefined,
        groupId: commentId,
        cardId,
        sessionId: '',
        label: entry.card.title,
      });
    let history = '';
    try {
      history = storedCommentRows(cardId).slice(-ANSWER_COMMENT_MESSAGES)
        .map((comment) => `${comment.role}: ${clip(comment.text, ANSWER_HEAD_CHAR_LIMIT)}`)
        .join('\n\n');
    } catch (error) {
      console.warn('[feed] comment history read failed:', error?.message ?? error);
    }
    const answerText = await generateAnswerText({
      comment: text,
      history,
      intent,
      card,
      threads: [],
      directory: undefined,
      groupId: commentId,
      cardId,
      sessionId: '',
      label: card.title,
    });
    const replyText = validateSessionLinks(answerText, []);
    appendCommentRows(cardId, [
      {
        id: commentId,
        role: 'user',
        text: clip(text, ANSWER_COMMENT_CHAR_LIMIT),
        at: startedAt,
        outcome: 'answered',
      },
      { id: nextCommentId(startedAt), role: 'assistant', text: replyText, at: startedAt + 1 },
    ]);
    return { action: 'answer' };
  };

  /** The session path: prompt the session as itself — its own agent and its
   * own policy apply; the feed never switches them from a comment. */
  const runAsk = async (sessionId, { text, target }) => {
    const client = createClient(target.directory || null);
    if (await isSessionRunning(client, target.targetSessionId)) {
      throw new FeedError(409, 'the agent is still working on that session', 'feed-busy');
    }
    let messageId = '';
    try {
      const prompted = await client.session.prompt({ sessionID: target.targetSessionId, text });
      messageId = asNonEmptyString(prompted?.info?.id) ?? '';
    } catch (error) {
      throw new FeedError(502, asNonEmptyString(error?.message) ?? 'the comment could not be sent', 'comment-failed');
    }
    // The related-session selection describes the previous turn now.
    threadCache.delete(sessionId);
    return { ok: true, action: 'ask', sessionId: target.targetSessionId, messageId };
  };

  // --- proactive cards ------------------------------------------------------

  /** Issue snapshots already linked to a session. Pulls and changes stay out. */
  const readLinkedIssues = (metadata) => {
    const namespace = isPlainObject(metadata?.openchamber) ? metadata.openchamber : null;
    const list = Array.isArray(namespace?.linked_issues) ? namespace.linked_issues : [];
    const issues = [];
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const kind = asNonEmptyString(item.kind) ?? '';
      const thread = asNonEmptyString(item.thread) ?? '';
      const isIssue = kind === 'issue'
        || kind === 'linear'
        || (kind === 'external' && thread === 'issue')
        || (kind === 'guest' && thread !== 'pull');
      if (!isIssue) continue;
      const id = asNonEmptyString(item.id);
      const title = asNonEmptyString(item.title);
      if (!id || !title) continue;
      const identifier = asNonEmptyString(item.identifier)
        ?? (Number.isFinite(item.number) ? `#${item.number}` : '');
      issues.push({ id, identifier, title, url: asNonEmptyString(item.url) ?? '' });
      if (issues.length >= IDEA_ISSUE_LIMIT) break;
    }
    return issues;
  };

  const isLiveSourceSession = (session) => {
    const row = normalizeSessionRow(session);
    return Boolean(row.id) && !row.parentID && !row.time.archived && !isArchivedSession(row.id);
  };

  /**
   * The question, suggestion, and reply snapshots that go into the card store.
   * Each is skipped when the session it is grounded in is gone, so a stale card
   * never outlives its work.
   */
  const sideCardSnapshots = async ({ sessions, archived }) => {
    const rows = new Map();
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!isLiveSourceSession(session)) continue;
      const row = normalizeSessionRow(session);
      rows.set(row.id, row);
    }

    let pending = {};
    try {
      pending = readPendingRequests?.() ?? {};
    } catch (error) {
      console.warn('[feed] pending questions read failed:', error?.message || error);
    }
    const questions = questionSnapshotsFor({ sessions, archived, pending });

    const ideas = [];
    if (ideaStore) {
      try {
        const stored = await ideaStore.read();
        for (const idea of stored.ideas) {
          const sourceRow = rows.get(idea.sourceSessionId);
          if (sourceRow) ideas.push(ideaSnapshotFor({ idea, sourceRow }));
        }
      } catch (error) {
        console.warn('[feed] suggestion read failed:', error?.message || error);
      }
    }

    const answers = [];
    if (answerStore) {
      try {
        const stored = await answerStore.read();
        for (const answer of stored) {
          const sourceRow = rows.get(answer.cardId);
          if (sourceRow) answers.push(answerSnapshotFor({ answer, sourceRow }));
        }
      } catch (error) {
        console.warn('[feed] reply read failed:', error?.message || error);
      }
    }

    // Delegated cards stand on their own: a card with no source session still
    // belongs in the feed, so nothing here requires a live row behind it.
    const delegated = [];
    if (delegatedStore) {
      try {
        const stored = await delegatedStore.read();
        for (const card of stored.cards) delegated.push(delegatedSnapshotFor({ card }));
      } catch (error) {
        console.warn('[feed] delegated cards read failed:', error?.message || error);
      }
    }

    return { questions, ideas, answers, delegated };
  };

  /** What one generation call reads: the work unit, the latest caption, and linked issues. */
  const buildIdeaSources = async (entries, work) => {
    const store = requireFeedStore();
    let stored;
    try {
      store.syncCards(work);
      stored = store.readCards(work.map((snapshot) => snapshot.id));
    } catch (error) {
      throw asStoreError(error);
    }
    const sources = [];
    for (const entry of entries.slice(0, IDEA_SOURCE_LIMIT)) {
      const row = entry.row;
      const entryCard = stored.get(row.id);
      const latest = entryCard?.posts.at(-1) ?? null;
      const fresh = latest && isPostFresh({ post: latest, card: entryCard?.card });
      sources.push({
        row,
        sessionId: row.id,
        title: row.title,
        projectLabel: directoryLabel(row.directory),
        objective: entry.goal ? await objectiveFor(row, entry.goal) : '',
        update: fresh ? latest.text : '',
        issues: readLinkedIssues(row.metadata),
      });
    }
    return sources;
  };

  /**
   * The session's own local model keeps one prompt cache per slot. A side call
   * that names the same model evicts it, so the generation waits instead.
   */
  const usesSessionModel = (described, sources) => described.localEndpoint
    && sources.some(({ row }) => isPlainObject(row.model)
      && described.providerID === row.model.providerID
      && described.modelID === row.model.id);

  const generateIdeas = async ({ force = false } = {}) => {
    if (!ideaStore) return { cards: [], generatedAt: 0, cached: false };
    let stored;
    try {
      stored = await ideaStore.read();
    } catch {
      stored = { generatedAt: 0, ideas: [] };
    }

    const sessions = await listAllSessions();
    const archived = readArchivedIds();
    const composed = composeCards({ sessions, archived, now: now() });
    const work = await workSnapshots(composed);
    const side = await sideCardSnapshots({ sessions, archived });
    const previews = await previewCardSnapshots();

    const passFor = (snapshots) => passStore.full({ buildCards: () => writeCardList(snapshots) });

    if (!force && stored.generatedAt > now() - IDEAS_CACHE_MS) {
      const page = await passFor([...work, ...side.questions, ...side.delegated, ...side.ideas, ...side.answers, ...previews]);
      return {
        cards: page.cards,
        nextCursor: page.nextCursor,
        generatedAt: stored.generatedAt,
        cached: true,
      };
    }

    const sources = await buildIdeaSources(composed, work);
    if (sources.length === 0) {
      const saved = await ideaStore.replace({ ideas: [], generatedAt: now() });
      const page = await passFor([...work, ...side.questions, ...side.delegated, ...side.answers, ...previews]);
      return {
        cards: page.cards,
        nextCursor: page.nextCursor,
        generatedAt: saved.generatedAt,
        cached: false,
      };
    }

    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const described = await describeSmallModel({ directory: sources[0].row.directory || undefined });
    if (!described) {
      throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    }
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }
    if (usesSessionModel(described, sources)) {
      throw new FeedError(409, 'the session model is in use', 'feed-deferred');
    }

    const callAt = now();
    const result = await recordModelCall({
      store: feedStore,
      kind: 'ideas',
      groupId: `ideas-${callAt.toString(36)}`,
      now,
    }, (onRequest) => generateSmallModelText({
      system: buildIdeasSystemPrompt(),
      prompt: buildIdeasPrompt({ sources }),
      responseSchema: IDEAS_RESPONSE_SCHEMA,
      maxOutputTokens: IDEA_MAX_OUTPUT_TOKENS,
      directory: sources[0].row.directory || undefined,
      onRequest,
    }));

    let parsed = null;
    try {
      parsed = JSON.parse(String(result?.text ?? ''));
    } catch {
      parsed = null;
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.ideas)) {
      throw new FeedError(502, 'the suggestions came back unreadable', 'feed-generation-failed');
    }

    const sourceById = new Map(sources.map((source) => [source.sessionId, source]));
    const used = new Set();
    const ideas = [];
    for (const candidate of parsed.ideas) {
      const title = clip(asNonEmptyString(candidate?.title) ?? '', IDEA_TITLE_CHAR_LIMIT).trim();
      const body = clip(asNonEmptyString(candidate?.body) ?? '', IDEA_BODY_CHAR_LIMIT).trim();
      const source = sourceById.get(asNonEmptyString(candidate?.sourceSessionId) ?? '');
      if (!title || !body || !source) continue;
      const issueId = asNonEmptyString(candidate?.issueId) ?? '';
      const issue = issueId ? source.issues.find((entry) => entry.id === issueId) : null;
      const fingerprint = hashString(`${source.sessionId}|${title.toLocaleLowerCase()}`);
      const id = `idea-${fingerprint}`;
      if (used.has(id)) continue;
      used.add(id);
      ideas.push({
        id,
        fingerprint,
        title,
        body,
        sourceSessionId: source.sessionId,
        sourceSessionTitle: source.title,
        sourceIssue: issue ? { identifier: issue.identifier, title: issue.title, url: issue.url } : null,
        createdAt: now(),
      });
      if (ideas.length >= IDEA_LIMIT) break;
    }

    const saved = await ideaStore.replace({ ideas, generatedAt: now() });
    const nextSide = await sideCardSnapshots({ sessions, archived });
    const page = await passFor([...work, ...nextSide.questions, ...nextSide.delegated, ...nextSide.ideas, ...nextSide.answers, ...previews]);
    return {
      cards: page.cards,
      nextCursor: page.nextCursor,
      generatedAt: saved.generatedAt,
      cached: false,
    };
  };

  const defaultDirectory = () => asNonEmptyString(getDefaultDirectory?.()) ?? '';

  /** The configured projects the card setup prompt may choose from. */
  const cardProjectChoices = async () => {
    if (!listConfiguredProjects) return [];
    try {
      const projects = await listConfiguredProjects();
      return (Array.isArray(projects) ? projects : [])
        .map((project) => ({
          id: asNonEmptyString(project?.id) ?? '',
          directory: asNonEmptyString(project?.path) ?? '',
          label: asNonEmptyString(project?.label) ?? '',
        }))
        .filter((project) => project.id && project.directory)
        .slice(0, CARD_PROJECT_LIMIT);
    } catch (error) {
      console.warn('[feed] card project list failed:', error?.message ?? error);
      return [];
    }
  };

  /** Feedback is a hint, never an authority: unreadable history is no history. */
  const cardFeedbackLines = async () => {
    if (!selectionFeedbackStore?.recent) return [];
    try {
      const recent = await selectionFeedbackStore.recent();
      return (Array.isArray(recent) ? recent : []).map((entry) => ({
        kept: entry.kept === true,
        note: asNonEmptyString(entry.note) ?? '',
        selection: selectionForPrompt(entry.selection),
      }));
    } catch (error) {
      console.warn('[feed] card feedback read failed:', error?.message ?? error);
      return [];
    }
  };

  const decideCardProject = async ({ context, cardId, projects, feedback }) => {
    if (projects.length === 0) return null;
    try {
      const { generateSmallModelText } = await getSmallModelService();
      const result = await recordModelCall({
        store: feedStore,
        kind: 'card-project',
        groupId: cardId,
        cardId,
        label: clip(context, 120),
        now,
      }, (onRequest) => generateSmallModelText({
        system: buildCardProjectSystemPrompt(),
        prompt: buildCardProjectPrompt({ context, projects, feedback }),
        responseSchema: CARD_PROJECT_RESPONSE_SCHEMA,
        maxOutputTokens: CARD_DECISION_MAX_OUTPUT_TOKENS,
        onRequest,
      }));
      let parsed = null;
      try { parsed = JSON.parse(String(result?.text ?? '')); } catch { parsed = null; }
      const id = asNonEmptyString(parsed?.projectId) ?? '';
      return projects.find((project) => project.id === id) ?? null;
    } catch (error) {
      // A bad decision is no decision: OpenCode's own default directory wins.
      console.warn('[feed] card project decision failed:', error?.message ?? error);
      return null;
    }
  };

  const cardCatalogues = async (directory) => {
    const client = createClient(directory || null);
    const catalogueRows = async (list) => {
      try {
        const response = await list?.();
        return Array.isArray(response?.data) ? response.data : [];
      } catch {
        return [];
      }
    };
    const [modelRows, agentRows] = await Promise.all([
      catalogueRows(() => client.model?.list()),
      catalogueRows(() => client.agent?.list()),
    ]);
    const models = modelRows
      .map((row) => ({
        providerID: asNonEmptyString(row?.providerID) ?? '',
        id: asNonEmptyString(row?.id) ?? '',
        label: asNonEmptyString(row?.name) ?? asNonEmptyString(row?.id) ?? '',
      }))
      .filter((model) => model.providerID && model.id)
      .slice(0, CARD_MODEL_LIMIT);
    const agents = agentRows
      .map((row) => ({
        id: asNonEmptyString(row?.id) ?? '',
        name: asNonEmptyString(row?.name) ?? '',
      }))
      .filter((agent) => agent.id)
      .slice(0, CARD_AGENT_LIMIT);
    return { models, agents };
  };

  const decideCardSelection = async ({ context, cardId, project, directory, feedback }) => {
    const { models, agents } = await cardCatalogues(directory);
    const chosen = { projectId: project?.id ?? '', directory, projectLabel: project?.label ?? '', model: null, agent: null };
    if (models.length === 0 && agents.length === 0) return normalizeSelection(chosen);
    try {
      const { generateSmallModelText } = await getSmallModelService();
      const result = await recordModelCall({
        store: feedStore,
        kind: 'card-selection',
        groupId: cardId,
        cardId,
        label: clip(context, 120),
        now,
      }, (onRequest) => generateSmallModelText({
        system: buildCardSelectionSystemPrompt(),
        prompt: buildCardSelectionPrompt({ context, models, agents, feedback }),
        responseSchema: CARD_SELECTION_RESPONSE_SCHEMA,
        maxOutputTokens: CARD_DECISION_MAX_OUTPUT_TOKENS,
        directory: directory || undefined,
        onRequest,
      }));
      let parsed = null;
      try { parsed = JSON.parse(String(result?.text ?? '')); } catch { parsed = null; }
      const providerID = asNonEmptyString(parsed?.modelProviderID) ?? '';
      const modelID = asNonEmptyString(parsed?.modelID) ?? '';
      const agentID = asNonEmptyString(parsed?.agent) ?? '';
      const model = models.find((item) => item.providerID === providerID && item.id === modelID) ?? null;
      const agent = agents.find((item) => item.id === agentID) ?? null;
      return normalizeSelection({
        ...chosen,
        model: model ? { providerID: model.providerID, id: model.id, label: model.label } : null,
        agent,
      });
    } catch (error) {
      // Invalid choices and failed calls both leave OpenCode's defaults in place.
      console.warn('[feed] card selection decision failed:', error?.message ?? error);
      return normalizeSelection(chosen);
    }
  };

  const removeCardSession = async (client, sessionId) => {
    try {
      if (client?.session?.remove) await client.session.remove({ sessionID: sessionId });
    } catch {
      // Cleanup is best effort; the card creation still reports its own failure.
    }
  };

  /** A session belongs to the card only once the first prompt was accepted. */
  const startCardSession = async ({ cardId, title, context, selection }) => {
    const directory = selection?.directory ?? '';
    const client = createClient(directory || null);
    const createInput = {
      metadata: { openchamber: { kind: 'feed-card', cardId, selection } },
    };
    if (title) createInput.title = title;
    if (directory) createInput.location = { directory };
    if (selection?.model?.providerID && selection.model.id) {
      createInput.model = { providerID: selection.model.providerID, id: selection.model.id };
    }
    if (selection?.agent?.id) createInput.agent = selection.agent.id;
    const created = await client.session.create(createInput);
    const sessionId = asNonEmptyString(created?.id);
    if (!sessionId) throw new Error('failed to create session');
    const createdAt = now();
    let messageId = '';
    try {
      const prompted = await client.session.prompt({ sessionID: sessionId, text: context });
      messageId = asNonEmptyString(prompted?.info?.id) ?? '';
    } catch (error) {
      await removeCardSession(client, sessionId);
      throw error;
    }
    return { client, sessionId, messageId, title, directory, selection, createdAt };
  };

  /** Announce the session only once its card is stored and cannot be rolled back. */
  const announceCardSession = (started) => {
    try {
      emitSessionCreatedEvent?.({
        sessionID: started.sessionId,
        directory: started.directory || null,
        createdAt: started.createdAt,
        title: started.title,
        promptDispatched: false,
        projectID: started.selection?.projectId || undefined,
      });
    } catch (error) {
      console.warn('[feed] card session event failed:', error?.message ?? error);
    }
  };

  /** Spin up a fresh OpenChamber session grounded in the card and its chat. */
  const runAgentSpinUp = async (cardId, { text, entry, at, commentId }) => {
    const card = cardContextFor(entry);
    let selection = entry.card.selection ?? null;
    if (!selection?.directory) {
      let sourceDirectory = '';
      if (entry.card.sourceSessionId) {
        try {
          sourceDirectory = (await requireFeedSession(entry.card.sourceSessionId)).directory || '';
        } catch {
          sourceDirectory = '';
        }
      }
      const feedback = await cardFeedbackLines();
      const projects = await cardProjectChoices();
      let project = sourceDirectory
        ? (projects.find((item) => item.directory === sourceDirectory) ?? null)
        : null;
      const brief = [
        card.title ? `Card: ${card.title}` : '',
        card.projectLabel ? `Project: ${card.projectLabel}` : '',
        card.preview?.url ? `Preview URL: ${card.preview.url}` : '',
        card.preview?.branch ? `Branch: ${card.preview.branch}` : '',
        `Request: ${text}`,
      ].filter(Boolean).join('\n');
      if (!sourceDirectory) {
        project = await decideCardProject({ context: brief, cardId, projects, feedback });
        if (!project && projects.length > 0) {
          const haystack = `${card.projectLabel} ${card.title}`.toLocaleLowerCase();
          project = projects.find((item) => item.label && haystack.includes(item.label.toLocaleLowerCase())) ?? null;
        }
      }
      const directory = sourceDirectory || project?.directory || defaultDirectory();
      selection = await decideCardSelection({
        context: brief,
        cardId,
        project,
        directory,
        feedback,
      });
    }

    let history = '';
    try {
      history = storedCommentRows(cardId).slice(-ANSWER_COMMENT_MESSAGES)
        .map((comment) => `${comment.role}: ${clip(comment.text, ANSWER_HEAD_CHAR_LIMIT)}`)
        .join('\n\n');
    } catch {
      history = '';
    }

    const sessionTitle = clip(text.replace(/\s+/g, ' ').trim(), 72) || clip(card.title, 72) || 'Feed agent';
    const agentPrompt = buildAgentLaunchPrompt({ instruction: text, card, history });
    let started;
    try {
      started = await startCardSession({ cardId, title: sessionTitle, context: agentPrompt, selection });
    } catch (error) {
      throw new FeedError(502, asNonEmptyString(error?.message) ?? 'could not start an agent session', 'comment-failed');
    }
    announceCardSession(started);
    appendCommentRows(cardId, [{
      id: commentId,
      role: 'user',
      text: clip(text, COMMENT_TEXT_LIMIT),
      at,
      outcome: 'asked',
      targetSessionId: started.sessionId,
      messageId: started.messageId,
    }]);
    return {
      ok: true,
      action: 'ask',
      sessionId: started.sessionId,
      messageId: started.messageId,
      title: started.title,
    };
  };

  /**
   * One card from the note the reader typed. The note is the whole brief. The
   * Small Model decides whether it asks for work; only then do the setup
   * decisions read it and the note become a session's first message.
   */
  const createCard = async (contextInput) => {
    if (!delegatedStore) {
      throw new FeedError(503, 'the card store is unavailable', 'feed-store-unavailable');
    }
    const context = asNonEmptyString(contextInput);
    if (!context) throw new FeedError(400, 'a note is required', 'context-required');
    if (context.length > AUTHORED_CONTEXT_CHAR_LIMIT) {
      throw new FeedError(400, 'the note is too long', 'context-too-long');
    }

    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const described = await describeSmallModel();
    if (!described) {
      throw new FeedError(404, 'no small model is configured', 'small-model-unavailable');
    }
    if (described.hasLogin === false) {
      throw new FeedError(503, 'the small model has no credentials', 'small-model-unavailable');
    }

    const createdAt = now();
    // The fingerprint is this creation's own: the same note typed again is a
    // new card. Knowing it before
    // the call lets a failed creation still name its card in the trace.
    const fingerprint = hashString(`${context}|${createdAt}`);
    const cardId = `authored-${fingerprint}`;

    const result = await recordModelCall({
      store: feedStore,
      kind: 'authored',
      groupId: cardId,
      cardId,
      label: clip(context, 120),
      now,
    }, (onRequest) => generateSmallModelText({
      system: buildAuthoredCardSystemPrompt(),
      prompt: buildAuthoredCardPrompt({ context }),
      responseSchema: AUTHORED_RESPONSE_SCHEMA,
      maxOutputTokens: AUTHORED_MAX_OUTPUT_TOKENS,
      onRequest,
    }));

    let parsed = null;
    try {
      parsed = JSON.parse(String(result?.text ?? ''));
    } catch {
      parsed = null;
    }
    if (!isPlainObject(parsed)) {
      throw new FeedError(502, 'the card came back unreadable', 'feed-generation-failed');
    }
    const title = clip(asNonEmptyString(parsed.title) ?? '', AUTHORED_TITLE_CHAR_LIMIT).trim();
    const body = clip(asNonEmptyString(parsed.body) ?? '', AUTHORED_BODY_CHAR_LIMIT).trim();
    if (!title || !body) {
      throw new FeedError(502, 'the card came back unreadable', 'feed-generation-failed');
    }

    // A missing answer is no mandate to start work. A card-only note still
    // gets written; nothing behind it reaches a session or a setup picker.
    const startSession = parsed.startSession === true;
    let started = null;
    let selection = null;
    let directory = '';
    if (startSession) {
      const feedback = await cardFeedbackLines();
      const projects = await cardProjectChoices();
      const project = await decideCardProject({ context, cardId, projects, feedback });
      directory = project?.directory ?? defaultDirectory();
      selection = await decideCardSelection({
        context,
        cardId,
        project,
        directory,
        feedback,
      });
      started = await startCardSession({ cardId, title, context, selection });
    }

    const cardData = {
      id: cardId,
      fingerprint,
      labelKey: 'feed.authored.kicker',
      askable: Boolean(started),
      title,
      body,
      createdAt,
      updatedAt: createdAt,
      lastSignalAt: createdAt,
    };
    if (started) {
      cardData.directoryLabel = selection?.projectLabel || directoryLabel(directory);
      cardData.sources = [{ id: started.sessionId, title }];
      cardData.selection = selection;
    }

    let added;
    try {
      added = await delegatedStore.add(cardData);
    } catch (error) {
      if (started) await removeCardSession(started.client, started.sessionId);
      throw error;
    }
    if (!added?.ok) {
      if (started) await removeCardSession(started.client, started.sessionId);
      throw new FeedError(500, 'the card could not be stored', 'feed-generation-failed');
    }
    if (started) announceCardSession(started);

    const snapshot = delegatedSnapshotFor({ card: added.card });
    const wireCard = cardFor({ card: snapshot, posts: [], commentCount: 0 });
    // The card is already in the record store. The single-card write makes its
    // comment log addressable now; a full pass follows below.
    try {
      requireFeedStore().syncCards([snapshot]);
    } catch (error) {
      console.warn('[feed] created card sync failed:', error?.message ?? error);
    }

    let page;
    try {
      page = await getCardsPass();
    } catch (error) {
      // The card exists even when the list cannot be rebuilt. The surface gets
      // the card alone and does not ask the reader to type it again.
      console.warn('[feed] created card list read failed:', error?.message ?? error);
    }
    if (!page) return { card: wireCard };
    return {
      card: page.cards.find((card) => card.id === wireCard.id) ?? wireCard,
      cards: page.cards,
      nextCursor: page.nextCursor,
    };
  };

  /** Pickers for a correction: projects, plus the catalogues for one project. */
  const selectionOptions = async ({ projectId } = {}) => {
    const projects = await cardProjectChoices();
    const match = projects.find((project) => project.id === (asNonEmptyString(projectId) ?? ''));
    const directory = match?.directory ?? defaultDirectory();
    const { models, agents } = await cardCatalogues(directory);
    return {
      projects,
      models,
      agents,
      selection: normalizeSelection({
        projectId: match?.id ?? '',
        directory,
        projectLabel: match?.label ?? '',
      }),
    };
  };

  /** A Keep or Change answer affects later cards, never the running session. */
  const recordSelectionFeedback = async (cardId, bodyInput) => {
    if (!selectionFeedbackStore?.record) {
      throw new FeedError(503, 'selection feedback is unavailable', 'feed-store-unavailable');
    }
    const entry = await requireCard(cardId);
    if (entry.card.labelKey !== 'feed.authored.kicker') {
      throw new FeedError(404, 'this card does not support selection feedback', 'unsupported-card-action');
    }
    const selection = normalizeSelection(bodyInput?.selection) ?? entry.card.selection;
    if (!selection) {
      throw new FeedError(400, 'a setup choice is required', 'feed-invalid-selection');
    }
    const feedback = await selectionFeedbackStore.record({
      cardId,
      note: entry.card.body ?? '',
      kept: bodyInput?.kept === true,
      selection,
    });
    if (!feedback) throw new FeedError(400, 'a setup choice is required', 'feed-invalid-selection');
    return { ok: true, feedback };
  };

  const getCards = async () => ({ cards: writeCardList(await composeSnapshots()) });

  /** A new recording changes the pool, so the next read starts a fresh pass. */
  const ingestSupabaseVideo = async (request) => {
    if (!supabaseVideo) {
      throw new FeedError(503, 'Supabase video cards are not configured', 'feed-supabase-video-unconfigured');
    }
    const result = await supabaseVideo.ingest(request);
    if (result.created) passStore.invalidate();
    return result;
  };

  const getSupabaseVideoAsset = async ({ cardId, kind, range }) => {
    if (!supabaseVideo) {
      throw new FeedError(503, 'Supabase video cards are not configured', 'feed-supabase-video-unconfigured');
    }
    try {
      return await supabaseVideo.assetFor({ cardId, kind, range });
    } catch (error) {
      if (error instanceof FeedError) throw error;
      if (Number.isInteger(error?.statusCode)) throw error;
      throw new FeedError(502, 'the recording could not be read', 'feed-video-unavailable');
    }
  };

  const upsertPreviewCard = async (input) => {
    const store = requireFeedStore();
    const url = asNonEmptyString(input?.url);
    if (!url) throw new FeedError(400, 'preview url is required', 'feed-invalid-preview');
    let safeUrl;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad protocol');
      safeUrl = u.toString();
    } catch {
      throw new FeedError(400, 'preview url is invalid', 'feed-invalid-preview');
    }

    const provider = asNonEmptyString(input?.provider) ?? 'firebase-hosting';
    const repo = asNonEmptyString(input?.repo) ?? '';
    const branch = asNonEmptyString(input?.branch) ?? '';
    const commitSha = asNonEmptyString(input?.commitSha) ?? '';
    const label = asNonEmptyString(input?.label) ?? '';
    const rawPr = Number(input?.prNumber);
    const prNumber = Number.isFinite(rawPr) && rawPr > 0 ? Math.trunc(rawPr) : null;
    const title = asNonEmptyString(input?.title)
      ?? (prNumber ? `PR #${prNumber} preview` : (branch ? `Preview: ${branch}` : 'Preview deploy'));
    const body = asNonEmptyString(input?.body)
      ?? [repo, branch, commitSha ? commitSha.slice(0, 12) : ''].filter(Boolean).join(' · ');
    const nowMs = now();
    const rawExpires = Number(input?.expiresAt);
    const expiresAt = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.trunc(rawExpires) : null;
    const idSeed = asNonEmptyString(input?.id)
      ?? `${provider}:${repo}:${prNumber ? `pr-${prNumber}` : branch || commitSha || safeUrl}`;
    const id = `preview-${hashString(idSeed)}`;
    const prUrl = asNonEmptyString(input?.prUrl) ?? '';

    const card = {
      id,
      work: false,
      labelKey: 'feed.preview.kicker',
      askable: false,
      replyTo: '',
      sourceSessionId: '',
      sources: [],
      sourceGoalId: null,
      sessionTitle: '',
      title: clip(title, 120),
      directoryLabel: repo || provider,
      goalStatus: null,
      objectiveExcerpt: '',
      body: clip(body, 280),
      answerComment: '',
      issue: prNumber ? { identifier: `#${prNumber}`, title: clip(title, 120), url: prUrl } : null,
      formId: null,
      fingerprint: hashString(`${id}:${safeUrl}:${commitSha}`),
      createdAt: nowMs,
      sourceUpdatedAt: nowMs,
      sourceIdleAt: 0,
      goalUpdatedAt: 0,
      preview: {
        url: safeUrl,
        provider,
        branch,
        prNumber,
        commitSha,
        label,
        expiresAt,
        updatedAt: nowMs,
      },
    };

    try {
      store.upsertCard(card);
    } catch (error) {
      throw asStoreError(error);
    }

    passStore.invalidate();
    return { ok: true, cardId: id, url: safeUrl };
  };

  return {
    getCards,
    ingestSupabaseVideo,
    getSupabaseVideoAsset,
    getCardsPage,
    createCard,
    upsertPreviewCard,
    selectionOptions,
    recordSelectionFeedback,
    generateUpdate: (cardId, options) => runOnce(updateInflight, cardId, async () => {
      await requireWorkCard(await requireCard(cardId));
      return runUpdateGeneration(cardId, options);
    }),
    getMedia: (cardId) => runOnce(mediaInflight, cardId, () => runMediaLookup(cardId)),
    generateIdeas: (options) => runOnce(ideaInflight, 'ideas', () => generateIdeas(options)),
    postComment: (cardId, body) => runOnce(commentInflight, cardId, () => runComment(cardId, body)),
    getComments: (cardId) => readComments(cardId),
    getActivity: async ({ limit, before, kinds, cardId } = {}) => {
      const store = requireFeedStore();
      try {
        return store.readModelCalls({ limit, before, kinds, cardId });
      } catch (error) {
        throw asStoreError(error);
      }
    },
    getActivityGroup: async (groupId) => {
      const store = requireFeedStore();
      const id = asNonEmptyString(groupId);
      let calls;
      let summaryKey;
      let context = { subject: '', detail: '' };
      try {
        calls = id ? store.readModelCallGroup(id) : [];
        summaryKey = id ? store.readModelCallGroupSummaryKey(id) : '';
        if (id && calls.length > 0) context = store.readActivityContext(id) ?? context;
      } catch (error) {
        throw asStoreError(error);
      }
      if (calls.length === 0) {
        throw new FeedError(404, 'that activity was not found', 'trace-not-found');
      }
      const first = calls[0];
      return {
        group: {
          id: first.groupId,
          summaryKey,
          label: first.label,
          subject: context.subject,
          detail: context.detail,
          cardId: first.cardId,
          sessionId: first.sessionId,
          commentId: first.commentId,
          startedAt: first.startedAt,
        },
        calls,
      };
    },
    clearActivity: async (cardId) => {
      const store = requireFeedStore();
      try {
        return { cleared: store.clearModelCalls(cardId) };
      } catch (error) {
        throw asStoreError(error);
      }
    },
    setCardLiked: async (cardId, liked) => {
      const store = requireFeedStore();
      const id = asNonEmptyString(cardId);
      if (!id) throw new FeedError(400, 'a card id is required', 'feed-invalid-card');
      try {
        store.setCardSignal(id, 'like', liked === true);
        return { ok: true, liked: liked === true };
      } catch (error) {
        throw asStoreError(error);
      }
    },
    recordEngagement: async (events) => {
      if (!engagementStore) return { recorded: false };
      return engagementStore.record(events);
    },
  };
}
