// The feed's delegator. Session signals ping it: every finished turn arrives
// as the server vocabulary's idle status. After a quiet window it reads the
// session's latest exchange, asks the small model whether the exchange is
// worth a card, and writes or updates a delegated card when it is. Nothing
// polls: only live events arm a decision, and there is no backfill.

import { OpenCode } from '@opencode/client';

import { asNonEmptyString, isPlainObject } from './guards.js';

import { directoryLabel, hashString, nextPostId, normalizeGoal } from './compose.js';
import { recordModelCall } from './trace.js';
import {
  buildDelegatorGatePrompt,
  buildDelegatorGateSystemPrompt,
  buildDelegatorPrompt,
  buildDelegatorSystemPrompt,
  clip,
  DELEGATOR_BODY_CHAR_LIMIT,
  DELEGATOR_EXCHANGE_CHAR_LIMIT,
  DELEGATOR_GATE_MAX_OUTPUT_TOKENS,
  DELEGATOR_GATE_RESPONSE_SCHEMA,
  DELEGATOR_MAX_OUTPUT_TOKENS,
  DELEGATOR_RESPONSE_SCHEMA,
  DELEGATOR_SIBLING_LIMIT,
  DELEGATOR_TITLE_CHAR_LIMIT,
  DELEGATOR_UPDATE_CHAR_LIMIT,
  OBJECTIVE_EXCERPT_CHAR_LIMIT,
} from './prompt.js';

// Delegation is opt-in: it costs model calls on every finished exchange. The
// host decides whether it is enabled; this module never reads settings itself.
// Callers pass getTargets returning { enabled }, sync or async.
const QUIET_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const GENERATION_TIMEOUT_MS = 120_000;
const MESSAGE_PAGE_SIZE = 25;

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

/** The same shape every server-side hub consumer reads. */
const extractSessionStatus = (payload) => {
  if (!payload || payload.type !== 'session.status') return null;
  const properties = isPlainObject(payload.properties) ? payload.properties : {};
  const status = isPlainObject(properties.status) ? properties.status : {};
  const info = isPlainObject(properties.info) ? properties.info : {};
  const sessionId = asNonEmptyString(properties.sessionID) ?? '';
  const type = asNonEmptyString(status.type) ?? asNonEmptyString(info.type) ?? '';
  if (!sessionId || !type) return null;
  const directory = asNonEmptyString(properties.directory) ?? asNonEmptyString(info.directory) ?? '';
  return { sessionId, type, directory };
};

/** The newest exchanges of a session, oldest first, newest request paired with its reply. */
const readExchanges = (messages) => {
  const users = [];
  const assistants = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = asNonEmptyString(message?.type) ?? '';
    if (role !== 'user' && role !== 'assistant') continue;
    const text = messageText(message);
    if (!text) continue;
    if (role === 'user') {
      if (users.length < 2) users.push(text);
    } else if (assistants.length < 2) assistants.push(text);
    if (users.length >= 2 && assistants.length >= 2) break;
  }
  return users
    .map((request, index) => ({ request, reply: assistants[index] ?? '' }))
    .reverse();
};

const parseJsonObject = (value) => {
  let parsed = null;
  try {
    parsed = JSON.parse(String(value ?? ''));
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
};

export function createFeedDelegator({
  globalEventHub,
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  getSmallModelService,
  delegatedStore,
  feedStore = null,
  readObjective = null,
  isSessionArchived = async () => false,
  getTargets = () => ({ enabled: false }),
  createOpenCodeClient = null,
  quietMs = QUIET_MS,
  now = () => Date.now(),
}) {
  const timers = new Map();
  const inflight = new Map();
  let unsubscribe = null;
  let stopped = false;

  const client = (directory) => {
    if (createOpenCodeClient) return createOpenCodeClient(directory);
    // v2 scopes by header and rejects non-ASCII header values.
    const headers = { ...getOpenCodeAuthHeaders() };
    if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
    return OpenCode.make({
      baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
      headers,
    });
  };

  const clearTimer = (sessionId) => {
    const existing = timers.get(sessionId);
    if (existing) {
      clearTimeout(existing.timer);
      timers.delete(sessionId);
    }
  };

  /** A new turn started: the decision it armed describes a conversation that moved on. */
  const invalidate = (sessionId) => {
    clearTimer(sessionId);
    inflight.get(sessionId)?.controller.abort();
  };

  /** One update post on an existing card. A failed write costs the post, never the decision. */
  const appendCardPost = (cardId, rawText) => {
    if (!feedStore) return;
    const text = clip(asNonEmptyString(rawText) ?? '', DELEGATOR_UPDATE_CHAR_LIMIT).trim();
    if (!text) return;
    try {
      const stored = feedStore.readPosts(cardId);
      const generatedAt = now();
      feedStore.appendPost(cardId, {
        id: nextPostId(generatedAt, stored),
        text,
        generatedAt,
        parentId: stored.length > 0 ? stored[stored.length - 1].id : null,
        sourceIdleAt: 0,
        sourceGoalId: null,
        goalUpdatedAt: 0,
      });
    } catch (error) {
      console.warn('[feed-delegator] could not store the card update:', error?.message ?? error);
    }
  };

  const applyVerdict = async ({ verdict, sessionId, sessionTitle, projectLabel, exchanges, stored }) => {
    const action = asNonEmptyString(verdict?.action) ?? '';
    if (action === 'create') {
      const title = clip(asNonEmptyString(verdict?.title) ?? '', DELEGATOR_TITLE_CHAR_LIMIT).trim();
      const body = clip(asNonEmptyString(verdict?.body) ?? '', DELEGATOR_BODY_CHAR_LIMIT).trim();
      if (!title || !body) return;
      const sources = [{ id: sessionId, title: sessionTitle }];
      // The fingerprint keeps the same sources and title from making a second card.
      const fingerprint = hashString(`${sources.map((source) => source.id).sort().join(',')}|${title.toLocaleLowerCase()}`);
      const added = await delegatedStore.add({
        id: `delegated-${fingerprint}`,
        fingerprint,
        title,
        body,
        directoryLabel: projectLabel,
        sources,
        createdAt: now(),
        updatedAt: now(),
        lastSignalAt: now(),
      });
      if (added.ok) return;
      // The model asked to create what the feed already holds: the body still
      // says something new, so it lands as an update post.
      if (added.existing && body) appendCardPost(added.existing.id, body);
      return;
    }
    if (action === 'update') {
      const cardId = asNonEmptyString(verdict?.cardId) ?? '';
      const update = clip(asNonEmptyString(verdict?.update) ?? '', DELEGATOR_UPDATE_CHAR_LIMIT).trim();
      // An id the model invented names no card, and an empty note is not a note.
      if (!cardId || !update) return;
      if (!stored.cards.some((card) => card.id === cardId)) return;
      await delegatedStore.touch(cardId);
      appendCardPost(cardId, update);
    }
  };

  const decide = async (sessionId, directory, signal) => {
    const targets = await getTargets();
    if (!targets?.enabled) return;
    const requestOptions = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) });
    const session = await client(directory).session.get({ sessionID: sessionId }, requestOptions());
    // A subsession, a reverted history, or a put-away session leaves nothing behind.
    if (session?.id !== sessionId || session.parentID || session.revert?.messageID) return;
    if (await isSessionArchived(sessionId)) return;
    const sessionTitle = asNonEmptyString(session.title) ?? '';
    const projectLabel = directoryLabel(directory);

    const page = await client(directory).message.list(
      { sessionID: sessionId, limit: MESSAGE_PAGE_SIZE, order: 'desc' },
      requestOptions(),
    );
    const exchanges = readExchanges(page?.data);
    const latest = exchanges[exchanges.length - 1];
    if (!latest || (!latest.request && !latest.reply)) return;

    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const described = await describeSmallModel({ directory: directory || undefined });
    if (!described) return;
    if (described.hasLogin === false) return;
    // The same deferral rule every feed generation follows: a local server
    // keeps one prompt cache per slot, and a side call on the session's own
    // model would evict it.
    if (described.localEndpoint && isPlainObject(session.model)
      && described.providerID === session.model.providerID
      && described.modelID === session.model.id) {
      return;
    }

    const goal = normalizeGoal(session.metadata);
    const objective = goal
      ? (goal.objective || (readObjective ? (await readObjective(sessionId)) ?? '' : ''))
      : '';

    const stored = await delegatedStore.read();
    signal.throwIfAborted();

    // The gate and the synthesis are one decision: one group, two calls.
    const decisionAt = now();
    const groupId = `delegation-${sessionId}-${decisionAt.toString(36)}`;
    const trace = {
      store: feedStore,
      groupId,
      cardId: '',
      sessionId,
      label: sessionTitle,
      now,
    };

    const gate = parseJsonObject((await recordModelCall({
      ...trace,
      kind: 'delegation-gate',
    }, (onRequest) => generateSmallModelText({
      system: buildDelegatorGateSystemPrompt(),
      prompt: buildDelegatorGatePrompt({
        sessionTitle,
        projectLabel,
        exchange: [
          `user asked: ${clip(latest.request, DELEGATOR_EXCHANGE_CHAR_LIMIT) || '(no request recorded)'}`,
          `the work answered: ${clip(latest.reply, DELEGATOR_EXCHANGE_CHAR_LIMIT) || '(no answer recorded)'}`,
        ].join('\n'),
        cardTitles: stored.cards.slice(0, DELEGATOR_SIBLING_LIMIT).map((card) => card.title),
      }),
      responseSchema: DELEGATOR_GATE_RESPONSE_SCHEMA,
      maxOutputTokens: DELEGATOR_GATE_MAX_OUTPUT_TOKENS,
      directory: directory || undefined,
      signal,
      onRequest,
    })))?.text);
    // An unreadable gate is not a card: the safe side is to leave the feed alone.
    if (gate?.worth !== true) return;

    const verdict = parseJsonObject((await recordModelCall({
      ...trace,
      kind: 'delegation-synthesis',
    }, (onRequest) => generateSmallModelText({
      system: buildDelegatorSystemPrompt(),
      prompt: buildDelegatorPrompt({
        sessionTitle,
        projectLabel,
        objective,
        exchanges,
        cards: stored.cards.slice(0, DELEGATOR_SIBLING_LIMIT).map((card) => ({ id: card.id, title: card.title, body: card.body })),
        gateReason: asNonEmptyString(gate?.reason) ?? '',
      }),
      responseSchema: DELEGATOR_RESPONSE_SCHEMA,
      maxOutputTokens: DELEGATOR_MAX_OUTPUT_TOKENS,
      directory: directory || undefined,
      signal,
      onRequest,
    })))?.text);
    if (!verdict) return;
    signal.throwIfAborted();

    await applyVerdict({ verdict, sessionId, sessionTitle, projectLabel, exchanges, stored });
  };

  const startDecision = (sessionId, directory) => {
    if (stopped) return;
    if (inflight.has(sessionId)) return;
    const controller = new AbortController();
    inflight.set(sessionId, { controller });
    decide(sessionId, directory, controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.warn('[feed-delegator] decision failed:', error?.message ?? error);
        }
      })
      .finally(() => {
        inflight.delete(sessionId);
      });
  };

  const armTimer = (sessionId, directory) => {
    clearTimer(sessionId);
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      startDecision(sessionId, directory);
    }, quietMs);
    timer.unref?.();
    timers.set(sessionId, { timer });
  };

  const processPayload = (payload, directoryHint = '') => {
    if (stopped) return;
    const status = extractSessionStatus(payload);
    if (!status) return;
    if (status.type === 'idle') {
      armTimer(status.sessionId, status.directory || directoryHint);
    } else {
      invalidate(status.sessionId);
    }
  };

  const start = () => {
    if (!globalEventHub || !(globalEventHub.subscribeEvent instanceof Function)) return;
    console.log('[feed-delegator] listening for session events');
    unsubscribe = globalEventHub.subscribeEvent((event) => {
      const raw = asNonEmptyString(event?.directory);
      const directory = raw && raw !== 'global' ? raw : '';
      for (const payload of event?.translated?.() ?? []) {
        processPayload(payload, directory || payload.properties?.directory || '');
      }
    });
  };

  const stop = () => {
    stopped = true;
    unsubscribe?.();
    for (const sessionId of timers.keys()) clearTimer(sessionId);
    for (const { controller } of inflight.values()) controller.abort();
  };

  return { processPayload, start, stop };
};
