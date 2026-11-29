import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DELEGATOR_GATE_RESPONSE_SCHEMA,
  DELEGATOR_RESPONSE_SCHEMA,
} from './prompt.js';
import { createDelegatedStore } from './delegated.js';
import { createFeedDelegator } from './delegator.js';

const temps = [];

const NOW = 1_700_000_000_000;

const makeDelegatedStore = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-feed-delegator-'));
  temps.push(dataDir);
  return createDelegatedStore({ dataDir, now: () => 1_700_000_000_000 });
};

afterEach(async () => {
  while (temps.length > 0) {
    await fs.rm(temps.pop(), { recursive: true, force: true });
  }
});

const idlePayload = (sessionId = 'ses_one', directory = '/repo') => ({
  type: 'session.status',
  properties: { sessionID: sessionId, status: { type: 'idle' }, directory },
});

const busyPayload = (sessionId = 'ses_one', directory = '/repo') => ({
  type: 'session.status',
  properties: { sessionID: sessionId, status: { type: 'busy' }, directory },
});

const makeHub = () => {
  const handlers = [];
  return {
    handlers,
    subscribeEvent: (handler) => {
      handlers.push(handler);
      return () => {};
    },
    emit: (event) => {
      for (const handler of handlers) handler(event);
    },
  };
};

const sessionRecord = (overrides = {}) => ({
  id: 'ses_one',
  title: 'Ship the feed',
  parentID: null,
  revert: null,
  model: null,
  metadata: null,
  ...overrides,
});

const exchangeMessages = () => [
  { type: 'assistant', text: 'Design settled: push-only triggers, cards decoupled from sessions.' },
  { type: 'user', text: 'The exchanges on this thread should trigger the delegator.' },
  { type: 'assistant', text: 'Earlier answer.' },
  { type: 'user', text: 'Earlier question.' },
];

const makeOpenCodeClient = ({ session = sessionRecord(), messages = exchangeMessages() } = {}) => {
  const calls = [];
  const impl = {
    session: {
      get: async (input) => {
        calls.push(['session.get', input]);
        return session;
      },
    },
    message: {
      list: async (input) => {
        calls.push(['message.list', input]);
        return { data: messages };
      },
    },
  };
  return { createOpenCodeClient: () => impl, calls };
};

const makeSmallModel = ({ described, gate = null, verdict = null } = {}) => {
  const generations = [];
  return {
    generations,
    describeSmallModel: async () => described,
    generateSmallModelText: async (options) => {
      generations.push(options);
      options.onRequest?.([options.system, options.prompt].filter(Boolean).join('\n\n'));
      if (options.responseSchema === DELEGATOR_GATE_RESPONSE_SCHEMA) {
        if (!gate) throw new Error('no gate answer staged');
        return { text: JSON.stringify(gate) };
      }
      if (options.responseSchema === DELEGATOR_RESPONSE_SCHEMA) {
        if (!verdict) throw new Error('no verdict answer staged');
        return { text: JSON.stringify(verdict) };
      }
      throw new Error('unexpected generation');
    },
  };
};

const createDelegator = async ({
  enabled = true,
  described = { hasLogin: true, localEndpoint: false, providerID: 'p', modelID: 'm' },
  gate = null,
  verdict = null,
  session = undefined,
  messages = undefined,
  feedStore = null,
  quietMs = 10,
} = {}) => {
  const delegatedStore = await makeDelegatedStore();
  const hub = makeHub();
  const smallModel = makeSmallModel({ described, gate, verdict });
  const openCode = makeOpenCodeClient({ session, messages });
  const delegator = createFeedDelegator({
    globalEventHub: hub,
    buildOpenCodeUrl: (suffix) => `http://127.0.0.1:1${suffix}`,
    getOpenCodeAuthHeaders: () => ({}),
    getSmallModelService: async () => smallModel,
    delegatedStore,
    feedStore,
    getTargets: () => ({ enabled }),
    createOpenCodeClient: openCode.createOpenCodeClient,
    quietMs,
  });
  delegator.start();
  return { delegator, delegatedStore, hub, smallModel, openCode, settle: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
};

describe('feed delegator', () => {
  it('stays idle while the setting is off', async () => {
    const { hub, smallModel, openCode, settle } = await createDelegator({ enabled: false, gate: { worth: true, reason: 'x' } });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect(openCode.calls).toEqual([]);
    expect(smallModel.generations).toEqual([]);
  });

  it('does nothing when the gate says the exchange is not worth a card', async () => {
    const { hub, smallModel, delegatedStore, settle } = await createDelegator({
      gate: { worth: false, reason: 'ordinary progress' },
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect(smallModel.generations).toHaveLength(1);
    const read = await delegatedStore.read();
    expect(read.cards).toEqual([]);
  });

  it('writes a card when the gate says yes and the synthesis creates one', async () => {
    const { hub, delegatedStore, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'create', title: 'Event-driven delegator', body: 'The feed gains cards written from signals.' },
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    const read = await delegatedStore.read();
    expect(read.cards).toHaveLength(1);
    expect(read.cards[0]).toMatchObject({
      id: expect.stringMatching(/^delegated-/),
      title: 'Event-driven delegator',
      directoryLabel: 'repo',
    });
    expect(read.cards[0].sources).toEqual([{ id: 'ses_one', title: 'Ship the feed' }]);
  });

  it('keeps the gate and the synthesis in one trace group', async () => {
    const trace = [];
    const { hub, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'create', title: 'Event-driven delegator', body: 'The feed gains cards written from signals.' },
      feedStore: { appendModelCall: (call) => trace.push(call) },
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);

    expect(trace.map((call) => call.kind)).toEqual(['delegation-gate', 'delegation-synthesis']);
    expect(new Set(trace.map((call) => call.groupId)).size).toBe(1);
    expect(trace[0]).toMatchObject({ sessionId: 'ses_one', label: 'Ship the feed', status: 'ok' });
    expect(trace[0].requestText).toContain('The exchanges on this thread should trigger the delegator.');
    expect(trace[1].responseText).toContain('Event-driven delegator');
  });

  it('appends the body as an update post when the card already exists', async () => {
    const posts = [];
    const feedStore = {
      readPosts: (cardId) => posts.filter((post) => post.cardId === cardId).map(({ cardId: _dropped, ...post }) => post),
      appendPost: (cardId, post) => posts.push({ cardId, post }),
    };
    const { hub, delegatedStore, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'create', title: 'Event-driven delegator', body: 'A second note from a later exchange.' },
      feedStore,
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    const first = (await delegatedStore.read()).cards[0];
    expect(first).toBeTruthy();

    // The same sources and title ask again: the body lands as an update post
    // on the card the feed already holds.
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    const read = await delegatedStore.read();
    expect(read.cards).toHaveLength(1);
    expect(read.cards[0].id).toBe(first.id);
    expect(posts).toHaveLength(1);
    expect(posts[0].cardId).toBe(first.id);
    expect(posts[0].post.text).toBe('A second note from a later exchange.');
  });

  it('updates an existing card by id and records the note as a post', async () => {
    const posts = [];
    const feedStore = {
      readPosts: () => [],
      appendPost: (cardId, post) => posts.push({ cardId, post }),
    };
    const { hub, delegatedStore, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'update', cardId: 'delegated-known', update: 'The delegator now updates existing cards.' },
      feedStore,
    });
    await delegatedStore.add({
      id: 'delegated-known',
      fingerprint: 'fp-known',
      title: 'Event-driven delegator',
      body: 'The first statement.',
      directoryLabel: 'repo',
      sources: [{ id: 'ses_one', title: 'Ship the feed' }],
      createdAt: NOW - 1_000,
      updatedAt: NOW - 1_000,
      lastSignalAt: NOW - 1_000,
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect(posts).toHaveLength(1);
    expect(posts[0].cardId).toBe('delegated-known');
    const read = await delegatedStore.read();
    expect(read.cards[0].updatedAt).toBeGreaterThan(NOW - 1_000);
  });

  it('drops an update that names a card id it does not hold', async () => {
    const { hub, delegatedStore, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'update', cardId: 'delegated-invented', update: 'A note.' },
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect((await delegatedStore.read()).cards).toEqual([]);
  });

  it('skips a subsession before reading any messages', async () => {
    const { hub, smallModel, openCode, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      session: sessionRecord({ parentID: 'ses_parent' }),
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect(openCode.calls.map(([name]) => name)).toEqual(['session.get']);
    expect(smallModel.generations).toEqual([]);
  });

  it('skips an archived session', async () => {
    const delegatedStore = await makeDelegatedStore();
    const hub = makeHub();
    const smallModel = makeSmallModel({ described: { hasLogin: true, localEndpoint: false, providerID: 'p', modelID: 'm' } });
    const openCode = makeOpenCodeClient();
    const delegator = createFeedDelegator({
      globalEventHub: hub,
      buildOpenCodeUrl: (suffix) => `http://127.0.0.1:1${suffix}`,
      getOpenCodeAuthHeaders: () => ({}),
      getSmallModelService: async () => smallModel,
      delegatedStore,
      getTargets: () => ({ enabled: true }),
      createOpenCodeClient: openCode.createOpenCodeClient,
      isSessionArchived: async () => true,
      quietMs: 10,
    });
    delegator.start();
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(openCode.calls.map(([name]) => name)).toEqual(['session.get']);
    expect(smallModel.generations).toEqual([]);
  });

  it('defers when the small model is the session model on a local endpoint', async () => {
    const { hub, smallModel, openCode, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      described: { hasLogin: true, localEndpoint: true, providerID: 'p', modelID: 'm' },
      session: sessionRecord({ model: { providerID: 'p', id: 'm' } }),
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    await settle(40);
    expect(openCode.calls.map(([name]) => name)).toEqual(['session.get', 'message.list']);
    expect(smallModel.generations).toEqual([]);
  });

  it('does not decide while a turn is running', async () => {
    const { hub, smallModel, openCode, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'create', title: 'T', body: 'B' },
    });
    hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    hub.emit({ directory: '/repo', translated: () => [busyPayload()] });
    await settle(40);
    expect(smallModel.generations).toEqual([]);
    expect(openCode.calls).toEqual([]);
  });

  it('collapses a burst of exchanges into one decision', async () => {
    const { hub, smallModel, settle } = await createDelegator({
      gate: { worth: true, reason: 'a design settled' },
      verdict: { action: 'create', title: 'Event-driven delegator', body: 'The feed gains cards written from signals.' },
    });
    for (let index = 0; index < 5; index += 1) {
      hub.emit({ directory: '/repo', translated: () => [idlePayload()] });
    }
    await settle(40);
    expect(smallModel.generations).toHaveLength(2);
  });
});
