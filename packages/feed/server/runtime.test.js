import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadSqliteOpener } from './sqlite.js';

import { MAX_CARD_POSTS, MAX_STORED_POSTS } from './compose.js';
import { createFeedRuntime } from './runtime.js';
import { openFeedStore } from './store.js';

const NOW = 1_700_000_000_000;

const session = (overrides = {}) => ({
  id: 'ses_one',
  title: 'Ship the feed',
  location: { directory: '/work/openchamber' },
  time: { created: NOW - 100_000, updated: NOW - 1_000, idle: NOW - 2_000 },
  metadata: {},
  ...overrides,
});

const goal = (overrides = {}) => ({
  id: 'goal_1',
  status: 'active',
  objective: 'Ship the feed',
  objectiveFile: false,
  updatedAt: NOW - 5_000,
  ...overrides,
});

const goalMetadata = (overrides = {}) => ({ openchamber: { goal: goal(overrides) } });

const memoryStore = () => {
  const open = loadSqliteOpener();
  if (!open) throw new Error('SQLite is required for feed runtime tests');
  return openFeedStore(open(':memory:'), { now: () => NOW });
};

const openCodeClient = ({ sessionsRef, messages = [], listFails = false, messagesFail = false, sessionPages = null, messagesBySession = null, actions = {}, catalogs = {}, createFails = false, promptFails = false }) => {
  let pageIndex = 0;
  return {
    session: {
      create: async (input) => {
        actions.create?.(input);
        if (createFails) throw new Error('session create failed');
        return { id: 'ses_card' };
      },
      remove: async (input) => {
        actions.remove?.(input);
      },
      list: async () => {
        if (listFails) throw new Error('opencode is down');
        if (sessionPages) {
          const page = sessionPages[Math.min(pageIndex, sessionPages.length - 1)];
          pageIndex += 1;
          return page;
        }
        return { data: sessionsRef.current, cursor: null };
      },
      get: async ({ sessionID }) => {
        const found = sessionsRef.current.find((item) => item.id === sessionID);
        if (!found) throw Object.assign(new Error('session not found'), { statusCode: 404 });
        return found;
      },
      switchAgent: async (input) => {
        actions.switchAgent?.(input);
      },
      prompt: async (input) => {
        actions.prompt?.(input);
        if (promptFails) throw new Error('session prompt failed');
        return { info: { id: 'msg_sent' } };
      },
    },
    model: {
      list: async () => ({ data: catalogs.models ?? [] }),
    },
    agent: {
      list: async () => ({ data: catalogs.agents ?? [] }),
    },
    message: {
      list: async ({ sessionID, limit }) => {
        if (messagesFail) throw new Error('messages unavailable');
        if (messagesBySession) return { data: messagesBySession[sessionID] ?? [], cursor: null };
        return { data: limit && limit <= 5 ? messages.slice(0, limit) : messages, cursor: null };
      },
    },
  };
};

const harness = ({
  sessions = [],
  messages = [],
  archived = {},
  objective = null,
  describe = { localEndpoint: false, hasLogin: true },
  generated = { text: 'Done' },
  listFails = false,
  messagesFail = false,
  sessionPages = null,
  engagement = null,
  ideaStore = null,
  answerStore = null,
  delegatedStore = null,
  selectionFeedbackStore = null,
  projects = [],
  defaultDirectory = '/work/openchamber',
  catalogs = {},
  createFails = false,
  promptFails = false,
  emitSessionCreated = null,
  pending = null,
  feedStore = memoryStore(),
} = {}) => {
  const store = feedStore;
  const state = {
    generateCalls: [],
    describeCalls: [],
    agentSwitches: [],
    prompts: [],
    sessionCreates: [],
    sessionRemoves: [],
    sessionCreatedEvents: [],
    engagementEvents: [],
    sessionsRef: { current: sessions },
    store,
  };
  const smallModel = {
    describeSmallModel: async (input) => {
      state.describeCalls.push(input);
      return describe;
    },
    generateSmallModelText: async (input) => {
      state.generateCalls.push(input);
      // The real service hands the joined prompt over before sending it; the
      // fake does the same so trace tests see what the feed would record.
      input.onRequest?.([input.system, input.prompt].filter(Boolean).join('\n\n'));
      // A function reads the call: the intent reading and the answer are two
      // calls in the same request, and tests need to tell them apart.
      return generated instanceof Function ? generated(input) : generated;
    },
  };
  const runtime = createFeedRuntime({
    buildOpenCodeUrl: () => 'http://opencode.test/',
    getOpenCodeAuthHeaders: () => ({ authorization: 'Bearer test' }),
    getSmallModelService: async () => smallModel,
    archiveStore: { getAll: () => archived, isArchived: (id) => Boolean(archived[id]) },
    feedStore: store,
    readObjective: async () => objective,
    ideaStore,
    answerStore,
    delegatedStore,
    selectionFeedbackStore,
    listConfiguredProjects: async () => projects,
    getDefaultDirectory: () => defaultDirectory,
    emitSessionCreatedEvent: (event) => { state.sessionCreatedEvents.push(event); emitSessionCreated?.(event); },
    readPendingRequests: () => pending ?? {},
    engagementStore: engagement
      ? {
          record: async (events) => {
            state.engagementEvents.push(...(Array.isArray(events) ? events : []));
            return { recorded: true };
          },
        }
      : null,
    createOpenCodeClient: () => openCodeClient({
      sessionsRef: state.sessionsRef,
      messages,
      listFails,
      messagesFail,
      sessionPages,
      catalogs,
      createFails,
      promptFails,
      actions: {
        switchAgent: (input) => state.agentSwitches.push(input),
        prompt: (input) => state.prompts.push(input),
        create: (input) => state.sessionCreates.push(input),
        remove: (input) => state.sessionRemoves.push(input),
      },
    }),
    now: () => NOW,
  });
  return { runtime, state };
};

/** A harness whose feed store already holds the cards a full pass composed. */
const seeded = async (args = {}) => {
  const h = harness(args);
  await h.runtime.getCards();
  return h;
};

const expectStatus = async (promise, statusCode, code) => {
  try {
    await promise;
    throw new Error('the call should have failed');
  } catch (error) {
    expect(error.statusCode).toBe(statusCode);
    if (code) expect(error.code).toBe(code);
  }
};

const runtimeWithModel = ({ sessions, answer, messagesBySession = null, archiveStore = { getAll: () => ({}), isArchived: () => false } }) => {
  const calls = [];
  const agentSwitches = [];
  const prompts = [];
  const sessionsRef = { current: sessions };
  const runtime = createFeedRuntime({
    buildOpenCodeUrl: () => 'http://opencode.test/',
    getOpenCodeAuthHeaders: () => ({}),
    getSmallModelService: async () => ({
      describeSmallModel: async () => ({ localEndpoint: false, hasLogin: true }),
      generateSmallModelText: async (input) => {
        calls.push(input);
        input.onRequest?.([input.system, input.prompt].filter(Boolean).join('\n\n'));
        return { text: answerFor(answer, input) };
      },
    }),
    archiveStore,
    feedStore: memoryStore(),
    readObjective: async () => null,
    createOpenCodeClient: () => openCodeClient({
      sessionsRef,
      messagesBySession: messagesBySession ?? {
        // Every related session leads with a comment by default.
        ...Object.fromEntries(sessions.map((session) => [session.id, [{ type: 'user', text: 'Do the thing' }]])),
      },
      actions: {
        switchAgent: (input) => agentSwitches.push(input),
        prompt: (input) => prompts.push(input),
      },
    }),
    now: () => NOW,
  });
  return { runtime, calls, sessionsRef, agentSwitches, prompts };
};

/** A model-backed runtime whose card store already holds a composed pass. */
const seededWithModel = async (args = {}) => {
  const h = runtimeWithModel(args);
  await h.runtime.getCards();
  return h;
};

const answerFor = (answer, input) => (answer instanceof Function ? answer(input) : answer);
const wirePosts = (posts) => posts.map(({ id, text, generatedAt, parentId }) => ({ id, text, generatedAt, parentId }));

describe('generateUpdate', () => {
  it('serves the fresh newest post without a generation', async () => {
    const stored = session({
      metadata: { openchamber: { feed: { posts: [{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }] } } },
    });
    const { runtime, state } = await seeded({ sessions: [stored] });
    expect(await runtime.generateUpdate('ses_one')).toEqual({
      posts: [{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }],
      cached: true,
    });
    expect(state.generateCalls).toHaveLength(0);
  });

  it('posts a stale update into the feed store', async () => {
    const stale = session({
      metadata: {
        openchamber: {
          goal: goal(),
          feed: { posts: [{ id: 'post-a', text: 'Old text', generatedAt: NOW - 30_000, parentId: null }] },
        },
      },
    });
    const { runtime, state } = await seeded({
      sessions: [stale],
      generated: { text: '  The feed endpoint is in place.  ' },
    });
    expect(await runtime.generateUpdate('ses_one')).toEqual({
      posts: [
        { id: 'post-a', text: 'Old text', generatedAt: NOW - 30_000, parentId: null },
        { id: `post-${NOW.toString(36)}`, text: 'The feed endpoint is in place.', generatedAt: NOW, parentId: 'post-a' },
      ],
      cached: false,
    });
    expect(wirePosts(state.store.readPosts('ses_one'))).toEqual([
      { id: 'post-a', text: 'Old text', generatedAt: NOW - 30_000, parentId: null },
      { id: `post-${NOW.toString(36)}`, text: 'The feed endpoint is in place.', generatedAt: NOW, parentId: 'post-a' },
    ]);
    expect(state.generateCalls).toHaveLength(1);
  });

  it('imports the legacy stored update as the first post and chains to it', async () => {
    const legacy = session({
      metadata: { openchamber: { feed: { text: 'Legacy caption', generatedAt: NOW - 30_000 } } },
    });
    const { runtime, state } = await seeded({ sessions: [legacy], generated: { text: 'The follow-up' } });
    const result = await runtime.generateUpdate('ses_one');
    const legacyId = `post-${(NOW - 30_000).toString(36)}`;
    expect(result.posts).toEqual([
      { id: legacyId, text: 'Legacy caption', generatedAt: NOW - 30_000, parentId: null },
      { id: `post-${NOW.toString(36)}`, text: 'The follow-up', generatedAt: NOW, parentId: legacyId },
    ]);
    // The prompt carries the previous post, so the new one continues the work
    // instead of restating it.
    expect(state.generateCalls[0].prompt).toContain('Legacy caption');
    expect(wirePosts(state.store.readPosts('ses_one'))).toEqual(result.posts);
  });

  it('sends the work unit and the newest exchange to the model', async () => {
    const { runtime, state } = await seeded({
      sessions: [session({ metadata: goalMetadata() })],
      // The shape OpenCode 2.x returns: the role is `type`, the newest page is
      // first, and `synthetic` records are context attached to the next message.
      messages: [
        { type: 'synthetic', text: 'Attached terminal output' },
        { type: 'assistant', content: [{ type: 'text', text: 'Wired the routes.' }] },
        { type: 'user', text: 'Build the feed surface' },
        { type: 'assistant', content: [{ type: 'text', text: 'Starting now.' }] },
        { type: 'user', text: 'Older request' },
      ],
    });
    await runtime.generateUpdate('ses_one');
    const prompt = state.generateCalls[0].prompt;
    expect(prompt).toContain('Ship the feed');
    expect(prompt).toContain('Build the feed surface');
    expect(prompt).toContain('Wired the routes.');
    expect(prompt).toContain('Project: openchamber');
    expect(prompt).not.toContain('Attached terminal output');
    expect(prompt).toContain('(none)');
  });

  it('reads no exchange from a page that holds only synthetic records', async () => {
    const { runtime, state } = await seeded({
      sessions: [session({ metadata: goalMetadata() })],
      messages: [{ type: 'synthetic', text: 'Attached terminal output' }],
    });
    await runtime.generateUpdate('ses_one');
    const prompt = state.generateCalls[0].prompt;
    expect(prompt).toContain('Latest request:\n(none yet)');
    expect(prompt).not.toContain('Attached terminal output');
  });

  it('posts a new one on demand even when the newest post is still current', async () => {
    const stored = session({
      metadata: { openchamber: { feed: { posts: [{ id: 'post-a', text: 'Old voice', generatedAt: NOW - 500, parentId: null }] } } },
    });
    const { runtime, state } = await seeded({ sessions: [stored], generated: { text: 'Done' } });
    const result = await runtime.generateUpdate('ses_one', { force: true });
    expect(result.cached).toBe(false);
    expect(result.posts.at(-1)).toMatchObject({ text: 'Done', parentId: 'post-a' });
    expect(result.posts).toHaveLength(2);
    expect(state.generateCalls).toHaveLength(1);
  });

  it('keeps the newest posts when the history outgrows the store', async () => {
    const posts = Array.from({ length: MAX_STORED_POSTS + 2 }, (_, index) => ({
      id: `post-${index}`,
      text: `Post ${index}`,
      generatedAt: NOW - 100_000 + index,
      parentId: index === 0 ? null : `post-${index - 1}`,
    }));
    const stale = session({ metadata: { openchamber: { feed: { posts } } } });
    const { runtime, state } = await seeded({ sessions: [stale], generated: { text: 'Done' } });
    const result = await runtime.generateUpdate('ses_one');
    expect(result.posts).toHaveLength(MAX_CARD_POSTS);
    const written = state.store.readPosts('ses_one');
    expect(written).toHaveLength(MAX_STORED_POSTS);
    expect(written[0].id).toBe('post-3');
    expect(written.at(-1)).toMatchObject({ text: 'Done', parentId: `post-${MAX_STORED_POSTS + 1}` });
  });

  it('answers a 404 when no small model is configured', async () => {
    const { runtime, state } = await seeded({ sessions: [session()], describe: null });
    await expectStatus(runtime.generateUpdate('ses_one'), 404, 'small-model-unavailable');
    expect(state.generateCalls).toHaveLength(0);
  });

  it('defers when the session model is the small model on a local endpoint', async () => {
    const { runtime, state } = await seeded({
      sessions: [session({ model: { providerID: 'local', id: 'llama-3' } })],
      describe: { providerID: 'local', modelID: 'llama-3', localEndpoint: true, hasLogin: true },
    });
    await expectStatus(runtime.generateUpdate('ses_one'), 409, 'feed-deferred');
    expect(state.generateCalls).toHaveLength(0);
  });

  it('fails without storing when the model answers nothing', async () => {
    const { runtime, state } = await seeded({ sessions: [session()], generated: { text: '   ' } });
    await expectStatus(runtime.generateUpdate('ses_one'), 502, 'feed-generation-failed');
    expect(state.store.readPosts('ses_one')).toEqual([]);
  });

  it('refuses an archived session', async () => {
    const { runtime } = await seeded({ sessions: [session()], archived: { ses_one: NOW } });
    await expectStatus(runtime.generateUpdate('ses_one'), 404, 'card-not-found');
  });

  it('refuses a card the feed does not hold', async () => {
    const { runtime } = await seeded({ sessions: [session()] });
    await expectStatus(runtime.generateUpdate('ses_missing'), 404, 'card-not-found');
  });

  it('still generates when the conversation cannot be read', async () => {
    const { runtime, state } = await seeded({ sessions: [session()], messagesFail: true });
    expect((await runtime.generateUpdate('ses_one')).posts.at(-1)).toMatchObject({ text: 'Done' });
    expect(state.generateCalls[0].prompt).toContain('(none yet)');
  });

  it('pays for one generation when two calls race', async () => {
    const { runtime, state } = await seeded({ sessions: [session()] });
    const [first, second] = await Promise.all([
      runtime.generateUpdate('ses_one'),
      runtime.generateUpdate('ses_one'),
    ]);
    expect(first).toEqual(second);
    expect(state.generateCalls).toHaveLength(1);
  });

  it('reads a file-backed objective for the prompt', async () => {
    const { runtime, state } = await seeded({
      sessions: [session({ metadata: goalMetadata({ objective: '', objectiveFile: true }) })],
      objective: 'Make the feed show real progress',
    });
    await runtime.generateUpdate('ses_one');
    expect(state.generateCalls[0].prompt).toContain('Make the feed show real progress');
  });
});

describe('getCardsPage', () => {
  it('serves the pool in pages and starts a new pass after the last page', async () => {
    const sessions = Array.from({ length: 10 }, (_, index) => session({
      id: `ses_${index}`,
      title: `Session ${index}`,
      time: { created: NOW - 100_000, updated: NOW - index, idle: NOW - 2_000 },
    }));
    const { runtime } = harness({ sessions });

    const first = await runtime.getCardsPage();
    expect(first.cards).toHaveLength(8);
    expect(first.reset).toBe(true);
    expect(first.nextCursor).toBeTruthy();

    const second = await runtime.getCardsPage({ cursor: first.nextCursor });
    expect(second.cards).toHaveLength(2);
    expect(second.reset).toBe(false);

    const third = await runtime.getCardsPage({ cursor: second.nextCursor });
    expect(third.cards).toHaveLength(8);
    expect(third.reset).toBe(true);
  });
});

describe('getCards', () => {
  it('composes cards from live sessions', async () => {
    const { runtime } = harness({
      sessions: [
        session({ id: 'ses_goal', metadata: goalMetadata() }),
        session({ id: 'ses_chat', title: 'A chat' }),
      ],
    });
    const { cards } = await runtime.getCards();
    expect(cards[0].goal).toEqual({ status: 'active', objectiveExcerpt: 'Ship the feed' });
    expect(cards[0].canPost).toBe(true);
    expect(cards[1].goal).toBeNull();
  });

  it('serves the posts the card store holds and judges them by its revision', async () => {
    const stored = session({
      metadata: { openchamber: { feed: { posts: [{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }] } } },
    });
    const { runtime, state } = harness({ sessions: [stored] });
    const fresh = await runtime.getCards();
    expect(fresh.cards[0].posts).toEqual([{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }]);
    expect(fresh.cards[0].latestFresh).toBe(true);

    state.sessionsRef.current = [{
      ...stored,
      time: { ...stored.time, idle: NOW },
    }];
    const stale = await runtime.getCards();
    expect(stale.cards[0].latestFresh).toBe(false);
  });

  it('hides an archived card and brings its posts back when it returns', async () => {
    const archived = {};
    const stored = session({
      metadata: { openchamber: { feed: { posts: [{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }] } } },
    });
    const { runtime } = harness({ sessions: [stored], archived });

    expect((await runtime.getCards()).cards).toHaveLength(1);

    archived.ses_one = NOW;
    expect((await runtime.getCards()).cards).toHaveLength(0);

    delete archived.ses_one;
    const restored = await runtime.getCards();
    expect(restored.cards[0].posts).toEqual([{ id: 'post-a', text: 'Tests are green', generatedAt: NOW - 500, parentId: null }]);
  });

  it('reports a missing card store instead of an empty feed', async () => {
    const { runtime } = harness({ sessions: [session()], feedStore: null });
    await expectStatus(runtime.getCards(), 503, 'feed-store-unavailable');
  });

  it('reports a failed session list instead of an empty feed', async () => {
    const { runtime } = harness({ sessions: [], listFails: true });
    await expectStatus(runtime.getCards(), 502, 'sessions-unavailable');
  });

  it('follows the session cursor onto the next page', async () => {
    const newest = session({ id: 'ses_new', time: { updated: NOW - 500, idle: 0, archived: 0 } });
    const older = session({ id: 'ses_old', time: { updated: NOW - 1_000, idle: 0, archived: 0 } });
    const { runtime } = harness({
      sessionPages: [
        { data: [newest], cursor: { next: 'page-2' } },
        { data: [older], cursor: { next: null } },
      ],
    });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.sessionId)).toEqual(['ses_new', 'ses_old']);
  });

  it('reports archive state it cannot read instead of guessing', async () => {
    const { runtime } = runtimeWithModel({
      sessions: [session()],
      answer: '{}',
      archiveStore: { getAll: () => { throw new Error('archive file is corrupt'); } },
    });
    await expectStatus(runtime.getCards(), 500, 'archive-unavailable');
  });
});

describe('getCards ordering', () => {
  it('leads with the newest card even when an older card has more attention', async () => {
    const newer = session({ id: 'ses_new', location: { directory: '/work/other' }, time: { updated: NOW - 3_600_000, idle: 0, archived: 0 } });
    const older = session({ id: 'ses_old', time: { updated: NOW - 48 * 3_600_000, idle: 0, archived: 0 } });
    const { runtime } = harness({
      sessions: [newer, older],
      engagement: {
        ses_old: { views: 5, dwellMs: 300_000, opens: 1, comments: 0, skips: 0, lastAt: NOW },
      },
    });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.sessionId)).toEqual(['ses_new', 'ses_old']);
  });

  it('records engagement events without using them to order cards', async () => {
    const { runtime, state } = harness({ sessions: [session()], engagement: {} });
    await runtime.recordEngagement([{ sessionId: 'ses_one', kind: 'open' }]);
    expect(state.engagementEvents).toEqual([{ sessionId: 'ses_one', kind: 'open' }]);
  });
});

describe('getMedia', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('serves the newest image the session produced inside its directory', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-media-'));
    const imagePath = path.join(directory, 'shot.png');
    await fs.writeFile(imagePath, png);

    const { runtime } = await seededWithModel({
      sessions: [session({ location: { directory } })],
      answer: '{}',
      messagesBySession: {
        ses_one: [{
          type: 'assistant',
          content: [{ type: 'text', text: `Here it is:\n\n![shot](${imagePath})` }],
        }],
      },
    });

    const canonical = await fs.realpath(imagePath);
    expect(await runtime.getMedia('ses_one')).toEqual({ media: { path: canonical } });
  });

  it('answers no media for a path outside the session directory', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-media-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-outside-'));
    const imagePath = path.join(outside, 'hidden.png');
    await fs.writeFile(imagePath, png);

    const { runtime } = await seededWithModel({
      sessions: [session({ location: { directory } })],
      answer: '{}',
      messagesBySession: {
        ses_one: [{ type: 'assistant', content: [{ type: 'text', text: `![x](${imagePath})` }] }],
      },
    });

    expect(await runtime.getMedia('ses_one')).toEqual({ media: null });
  });

  it('answers no media for a session that produced no image', async () => {
    const { runtime } = await seededWithModel({
      sessions: [session()],
      answer: '{}',
      messagesBySession: {
        ses_one: [{ type: 'assistant', content: [{ type: 'text', text: 'No picture here.' }] }],
      },
    });

    expect(await runtime.getMedia('ses_one')).toEqual({ media: null });
  });

  it('refuses media for a card that does not carry a session picture', async () => {
    const ideaStore = memoryIdeaStore({
      generatedAt: NOW - 1_000,
      ideas: [{
        id: 'idea-abc',
        fingerprint: 'fp',
        title: 'Stored idea',
        body: 'Still fresh.',
        sourceSessionId: 'ses_one',
        sourceSessionTitle: 'Ship the feed',
        sourceIssue: null,
        createdAt: NOW - 1_000,
      }],
    });
    const { runtime } = await seeded({ sessions: [session()], ideaStore });
    await expectStatus(runtime.getMedia('idea-abc'), 404, 'unsupported-card-action');
  });
});

const memoryAnswerStore = (initial = []) => {
  let answers = [...initial];
  return {
    async read() {
      return answers.map((answer) => ({ ...answer }));
    },
    async add(answer) {
      answers = [answer, ...answers.filter((entry) => entry.id !== answer.id)];
      return { ...answer };
    },
  };
};

/** An answer-path model: the reading picks the action, the answer writes the reply. */
const answerModel = (action, reply = 'The feed already lists goals.') => (input) => {
  if (String(input.system).includes('decide how to serve it')) {
    return { text: JSON.stringify({ action, depth: 0, reading: 'what the comment is about', confidence: 0.9 }) };
  }
  return { text: JSON.stringify({ text: reply }) };
};

describe('comments', () => {
  it('answers a comment without prompting a session, and puts a reply card in the feed', async () => {
    const answerStore = memoryAnswerStore();
    const { runtime, state } = await seeded({
      sessions: [session()],
      answerStore,
      generated: answerModel('answer'),
    });
    const result = await runtime.postComment('ses_one', { text: 'What does the feed show now?' });
    expect(result.action).toBe('answer');
    expect(result.cards.some((card) => card.labelKey === 'feed.answer.kicker'
      && card.body === 'The feed already lists goals.'
      && card.answeredComment === 'What does the feed show now?')).toBe(true);
    expect(state.prompts).toHaveLength(0);
    expect(state.agentSwitches).toHaveLength(0);
    const stored = await answerStore.read();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ cardId: 'ses_one', comment: 'What does the feed show now?' });
    // The exchange joins the card's log, so the sheet reads it as one thread.
    expect(state.store.readComments('ses_one').map((row) => ({ role: row.role, text: row.text, outcome: row.outcome }))).toEqual([
      { role: 'user', text: 'What does the feed show now?', outcome: 'answered' },
      { role: 'assistant', text: 'The feed already lists goals.', outcome: null },
    ]);
  });

  it('keeps a comment’s reading and reply in one trace group', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      answerStore: memoryAnswerStore(),
      generated: answerModel('answer'),
    });
    await runtime.postComment('ses_one', { text: 'What does the feed show now?' });

    const [user] = state.store.readComments('ses_one');
    const group = state.store.readModelCallGroup(user.id);
    expect(group.map((call) => call.kind)).toEqual(['intent', 'answer']);
    expect(group.every((call) => call.status === 'ok')).toBe(true);
    expect(group[0].requestText).toContain('What does the feed show now?');
    expect(group[1].requestText).toContain('what the comment is about');
    expect(group[1].responseText).toContain('The feed already lists goals.');
    const activity = await runtime.getActivityGroup(user.id);
    expect(activity.group.summaryKey).toBe('feed.activity.summary.commentAnswered');
    expect(activity.group.subject).toBe('What does the feed show now?');
    expect(activity.group.detail).toContain('The feed already lists goals.');

    const page = state.store.readModelCalls({ kinds: ['intent', 'answer'] });
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]).toMatchObject({
      groupId: user.id,
      summaryKey: 'feed.activity.summary.commentAnswered',
      callCount: 2,
      subject: 'What does the feed show now?',
      detail: 'The feed already lists goals.',
    });
  });

  it('keeps the prompt of an update as its own group', async () => {
    const { runtime, state } = await seeded({ sessions: [session()] });
    await runtime.generateUpdate('ses_one', { force: true });

    const [summary] = state.store.readModelCalls({ kinds: ['update'] }).groups;
    expect(summary).toMatchObject({
      kinds: ['update'],
      status: 'ok',
      label: 'Ship the feed',
      summaryKey: 'feed.activity.summary.update.success',
    });
    expect(summary.groupId).toMatch(/^update-ses_one-/);
    const [call] = state.store.readModelCallGroup(summary.groupId);
    expect(call.requestText).toContain('Ship the feed');
  });

  it('reads and clears activity for one card through the runtime', async () => {
    const { runtime } = await seeded({ sessions: [session()] });
    await runtime.generateUpdate('ses_one', { force: true });

    expect((await runtime.getActivity({ cardId: 'ses_one' })).groups).toHaveLength(1);
    expect((await runtime.getActivity({ cardId: 'ses_two' })).groups).toEqual([]);
    expect(await runtime.clearActivity('ses_one')).toEqual({ cleared: 1 });
    expect((await runtime.getActivity()).groups).toEqual([]);
  });

  it('asks in the card session when the reading says the comment wants work', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      answerStore: memoryAnswerStore(),
      generated: answerModel('ask'),
    });
    const result = await runtime.postComment('ses_one', { text: 'Add a header' });
    expect(result).toMatchObject({ ok: true, action: 'ask', sessionId: 'ses_one', messageId: 'msg_sent' });
    // The comment prompts the session as itself: the feed never switches its
    // agent from a comment.
    expect(state.agentSwitches).toEqual([]);
    expect(state.prompts).toEqual([{ sessionID: 'ses_one', text: 'Add a header' }]);
    expect(state.store.readComments('ses_one')).toEqual([
      expect.objectContaining({
        role: 'user',
        text: 'Add a header',
        outcome: 'asked',
        targetSessionId: 'ses_one',
        messageId: 'msg_sent',
      }),
    ]);
  });

  it('answers instead of asking when the reading is unsure', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      answerStore: memoryAnswerStore(),
      generated: (input) => (String(input.system).includes('decide how to serve it')
        // A low-confidence "ask" is clamped to the answer path.
        ? { text: JSON.stringify({ action: 'ask', depth: 0, reading: '', confidence: 0.2 }) }
        : { text: JSON.stringify({ text: 'Here is what I can see.' }) }),
    });
    const result = await runtime.postComment('ses_one', { text: 'Maybe do something' });
    expect(result.action).toBe('answer');
    expect(state.prompts).toHaveLength(0);
  });

  it('refuses a comment on a card the feed does not hold', async () => {
    const { runtime } = await seeded({ sessions: [session()] });
    await expectStatus(runtime.postComment('ses_missing', { text: 'Hi' }), 404, 'card-not-found');
  });

  it('reads only the card log, with running still derived from the session', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      messages: [
        { id: 'm2', type: 'assistant', finish: 'stop', time: { created: NOW - 400, completed: 5 }, content: [{ type: 'text', text: 'Done.' }] },
        { id: 'm1', type: 'user', text: 'Do it' },
      ],
    });
    // With no stored comments the section is empty; the running flag still
    // comes from the session's newest records.
    const empty = await runtime.getComments('ses_one');
    expect(empty.running).toBe(false);
    expect(empty.messages).toEqual([]);

    const busy = await seeded({ sessions: [session()], messages: [{ id: 'm3', type: 'user', text: 'Again' }] });
    expect((await busy.runtime.getComments('ses_one')).running).toBe(true);

    state.store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'Do it', at: NOW - 500, outcome: 'asked', targetSessionId: 'ses_one', messageId: 'm1' },
    ]);
    const result = await runtime.getComments('ses_one');
    // The sheet shows the card's log only: the session's reply text never
    // renders as a comment. The ask carries the session it ran in.
    expect(result.messages).toEqual([
      {
        id: 'cmt-1',
        role: 'user',
        text: 'Do it',
        at: NOW - 500,
        askedIn: { sessionId: 'ses_one', title: 'Ship the feed' },
      },
    ]);
    expect(result).not.toHaveProperty('sessionId');
  });

  it('keeps a gone ask session from breaking the log read', async () => {
    const { runtime, state } = await seeded({ sessions: [session()], messages: [] });
    state.store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'Do it', at: NOW - 500, outcome: 'asked', targetSessionId: 'ses_gone', messageId: 'm1' },
    ]);
    const result = await runtime.getComments('ses_one');
    expect(result.messages).toEqual([
      expect.objectContaining({ id: 'cmt-1', text: 'Do it' }),
    ]);
    // A gone session falls back to its id for the provenance line.
    expect(result.messages[0].askedIn).toEqual({ sessionId: 'ses_gone', title: 'ses_gone' });
  });

  it('still folds the session reply into the answer prompt after a stored ask', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      messages: [
        { id: 'm2', type: 'assistant', finish: 'stop', time: { created: NOW - 400, completed: 5 }, content: [{ type: 'text', text: 'The feed lists every goal.' }] },
        { id: 'm1', type: 'user', text: 'Do it' },
      ],
      answerStore: memoryAnswerStore(),
      generated: answerModel('answer'),
    });
    state.store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'Do it', at: NOW - 500, outcome: 'asked', targetSessionId: 'ses_one', messageId: 'm1' },
    ]);
    const result = await runtime.postComment('ses_one', { text: 'And what came of that?' });
    expect(result.action).toBe('answer');
    // The session's reply after the ask is context for the generated answer,
    // even though it never appears in the sheet.
    expect(state.generateCalls.at(-1).prompt).toContain('The feed lists every goal.');
  });

  it('drops transcript messages that predate the first stored ask from the answer context', async () => {
    const { runtime, state } = await seeded({
      sessions: [session()],
      messages: [
        { id: 'm1', type: 'user', text: 'Older session work', time: { created: NOW - 9_000 } },
        { id: 'm2', type: 'assistant', finish: 'stop', time: { created: NOW - 8_000, completed: 5 }, content: [{ type: 'text', text: 'Earlier reply.' }] },
      ],
      answerStore: memoryAnswerStore(),
      generated: answerModel('answer'),
    });
    state.store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'Newer ask', at: NOW - 500, outcome: 'asked', targetSessionId: 'ses_one', messageId: '' },
    ]);
    await runtime.postComment('ses_one', { text: 'What about now?' });
    expect(state.generateCalls.at(-1).prompt).not.toContain('Earlier reply.');
  });

  it('keeps only the sessions it read when a reply links one', async () => {
    const answerStore = memoryAnswerStore();
    const { runtime } = await seeded({
      sessions: [session(), session({ id: 'ses_rel', title: 'Auth work' })],
      answerStore,
      messages: [{ type: 'user', text: 'Fix the login' }],
      generated: (input) => {
        const system = String(input.system);
        if (system.includes('decide how to serve it')) {
          return { text: JSON.stringify({ action: 'answer', depth: 1, reading: '', confidence: 0.9 }) };
        }
        if (system.includes('pick which existing sessions relate')) {
          return { text: JSON.stringify({ ids: ['ses_rel'] }) };
        }
        return { text: JSON.stringify({ text: 'The [auth session](openchamber://session/ses_rel) and the [ghost](openchamber://session/ses_ghost) cover it.' }) };
      },
    });
    const result = await runtime.postComment('ses_one', { text: 'Where is auth now?' });
    expect(result.action).toBe('answer');

    const stored = (await answerStore.read())[0];
    // A session the answer actually read stays linked; an invented one is
    // stripped to its label, so a comment can never point at an arbitrary
    // session.
    expect(stored.text).toContain('[auth session](openchamber://session/ses_rel)');
    expect(stored.text).not.toContain('ses_ghost');
    expect(stored.text).toContain('ghost');
  });

  it('shows a stored answer exchange from the log', async () => {
    const { runtime, state } = await seeded({ sessions: [session()], messages: [] });
    state.store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'What does the feed show now?', at: NOW - 500, outcome: 'answered', targetSessionId: 'ses_one', answerId: 'answer-abc' },
      { id: 'cmt-2', role: 'assistant', text: 'It lists goals.', at: NOW - 499, answerId: 'answer-abc' },
    ]);
    const result = await runtime.getComments('ses_one');
    expect(result.messages).toEqual([
      { id: 'cmt-1', role: 'user', text: 'What does the feed show now?', at: NOW - 500, askedIn: null },
      { id: 'cmt-2', role: 'assistant', text: 'It lists goals.', at: NOW - 499, askedIn: null },
    ]);
  });
});

describe('comments on a suggestion', () => {
  const ideaSeed = (overrides = {}) => ({
    id: 'idea-abc',
    fingerprint: 'fp',
    title: 'Decide the empty state',
    body: 'Pick the words the feed shows when nothing is there yet.',
    sourceSessionId: 'ses_one',
    sourceSessionTitle: 'Ship the feed',
    sourceIssue: { identifier: '#12', title: 'Empty feed has no next step', url: '' },
    createdAt: NOW - 1_000,
    ...overrides,
  });

  const harnessWithIdea = async (harnessOverrides = {}, ideaOverrides = {}) => seeded({
    sessions: [session()],
    ideaStore: memoryIdeaStore({ generatedAt: NOW - 1_000, ideas: [ideaSeed(ideaOverrides)] }),
    ...harnessOverrides,
  });

  it('answers from the idea and its source card without touching a session', async () => {
    const { runtime, state } = await harnessWithIdea({ generated: answerModel('answer') });
    const result = await runtime.postComment('idea-abc', { text: 'Why this idea?' });
    expect(result).toEqual({ action: 'answer' });
    expect(state.prompts).toHaveLength(0);
    expect(state.agentSwitches).toHaveLength(0);
    // The reading sees the idea, its issue, and the source project.
    expect(state.generateCalls[0].prompt).toContain('kind: record');
    expect(state.generateCalls[0].prompt).toContain('Decide the empty state');
    expect(state.generateCalls[0].prompt).toContain('#12');
    expect(state.generateCalls.at(-1).prompt).toContain('project: openchamber');
    // A record card flips the reading's default toward action: a reaction to
    // the idea is work to start, not a comment to chat about.
    expect(state.generateCalls[0].system).toContain('prefer "ask"');
    // The reply engages with the push; it never restates status.
    expect(state.generateCalls.at(-1).prompt).toContain('a status report is not a reply');
    const rows = state.store.readComments('idea-abc');
    expect(rows.map((row) => ({ role: row.role, text: row.text, outcome: row.outcome }))).toEqual([
      { role: 'user', text: 'Why this idea?', outcome: 'answered' },
      { role: 'assistant', text: 'The feed already lists goals.', outcome: null },
    ]);
  });

  it('asks a suggestion comment in the session the idea came from', async () => {
    const { runtime, state } = await harnessWithIdea({ generated: answerModel('ask') });
    const result = await runtime.postComment('idea-abc', { text: 'Do this now' });
    expect(result).toMatchObject({ ok: true, action: 'ask', sessionId: 'ses_one', messageId: 'msg_sent' });
    // The comment prompts the session as itself; the feed never switches the
    // session's agent.
    expect(state.agentSwitches).toEqual([]);
    expect(state.prompts).toEqual([{ sessionID: 'ses_one', text: 'Do this now' }]);
    expect(state.store.readComments('idea-abc')).toEqual([
      expect.objectContaining({ role: 'user', text: 'Do this now', outcome: 'asked', targetSessionId: 'ses_one', messageId: 'msg_sent' }),
    ]);
  });

  it('reads a suggestion conversation from the log with the source turn running', async () => {
    const { runtime, state } = await harnessWithIdea({
      messages: [
        { id: 'm2', type: 'user', text: 'Why this idea?', time: { created: NOW - 490 } },
        { id: 'm3', type: 'user', text: 'Picking it up', time: { created: NOW - 100 } },
      ],
    });
    state.store.appendComments('idea-abc', [
      { id: 'cmt-1', role: 'user', text: 'Why this idea?', at: NOW - 500, outcome: 'asked', targetSessionId: 'ses_one', messageId: '' },
    ]);
    const result = await runtime.getComments('idea-abc');
    expect(result.running).toBe(true);
    // The log alone: the session's transcript never renders as a comment. The
    // ask carries the session it ran in, named by its title.
    expect(result.messages.map((message) => message.id)).toEqual(['cmt-1']);
    expect(result.messages[0].askedIn).toEqual({ sessionId: 'ses_one', title: 'Ship the feed' });
  });

  it('refuses a comment on a card the feed does not hold', async () => {
    const { runtime } = await harnessWithIdea({ generated: answerModel('answer') }, { id: 'idea-other' });
    await expectStatus(runtime.postComment('idea-zzz', { text: 'Hi' }), 404, 'card-not-found');
    await expectStatus(runtime.getComments('idea-zzz'), 404, 'card-not-found');
  });

  it('defers a suggestion answer that would evict the source session model', async () => {
    const { runtime } = await harnessWithIdea({
      sessions: [session({ model: { providerID: 'local', id: 'small' } })],
      describe: { localEndpoint: true, hasLogin: true, providerID: 'local', modelID: 'small' },
      generated: answerModel('answer'),
    });
    await expectStatus(runtime.postComment('idea-abc', { text: 'Why this idea?' }), 409, 'feed-deferred');
  });
});

const memoryIdeaStore = ({ generatedAt = 0, ideas = [] } = {}) => {
  let state = { generatedAt, ideas };
  return {
    async read() {
      return { generatedAt: state.generatedAt, ideas: [...state.ideas] };
    },
    async replace({ ideas: next, generatedAt: at }) {
      state = { generatedAt: at, ideas: next };
      return { ideas: [...next], generatedAt: at };
    },
  };
};

const linkedIssue = (overrides = {}) => ({
  id: 'acme/app#12',
  number: 12,
  title: 'Empty feed has no next step',
  url: 'https://github.com/acme/app/issues/12',
  kind: 'issue',
  linkedAt: NOW,
  ...overrides,
});

describe('getCards with proactive cards', () => {
  it('places a pending question by its session activity', async () => {
    const { runtime } = harness({
      sessions: [session()],
      pending: {
        ses_one: { forms: [{ id: 'form_1', sessionID: 'ses_one', title: 'Pick a branch name' }] },
      },
    });
    const { cards } = await runtime.getCards();
    expect(cards[0].sessionId).toBe('ses_one');
    expect(cards[1]).toMatchObject({
      id: 'question-form_1',
      labelKey: 'feed.question.kicker',
      sessionId: 'ses_one',
      title: 'Pick a branch name',
      formId: 'form_1',
      canPost: false,
    });
  });

  it('shows a stored idea beside the work it came from', async () => {
    const ideaStore = memoryIdeaStore({
      generatedAt: NOW - 1_000,
      ideas: [{
        id: 'idea-abc',
        fingerprint: 'fp',
        title: 'Stored idea',
        body: 'Still fresh.',
        sourceSessionId: 'ses_one',
        sourceSessionTitle: 'Ship the feed',
        sourceIssue: null,
        createdAt: NOW - 1_000,
      }],
    });
    const { runtime } = harness({ sessions: [session()], ideaStore });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.id)).toEqual(['ses_one', 'idea-abc']);
    expect(cards[1]).toMatchObject({
      labelKey: 'feed.idea.kicker',
      title: 'Stored idea',
      body: 'Still fresh.',
      sessionId: 'ses_one',
      sessionTitle: 'Ship the feed',
      canPost: false,
    });
  });

  it('drops an idea whose source session is gone', async () => {
    const ideaStore = memoryIdeaStore({
      ideas: [{
        id: 'idea-abc',
        fingerprint: 'fp',
        title: 'Old idea',
        body: 'Its session no longer exists.',
        sourceSessionId: 'ses_gone',
        sourceSessionTitle: 'Gone',
        sourceIssue: null,
        createdAt: NOW - 1_000,
      }],
    });
    const { runtime } = harness({ sessions: [session()], ideaStore });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.id)).toEqual(['ses_one']);
  });

  it('orders a newer answer ahead of the work it came from', async () => {
    const answerStore = memoryAnswerStore([{
      id: 'answer-abc',
      cardId: 'ses_one',
      commentId: 'answer-abc:comment',
      comment: 'What does the feed show?',
      text: 'It lists goals.',
      depth: 0,
      sourceSessionIds: [],
      createdAt: NOW - 500,
    }]);
    const { runtime } = harness({ sessions: [session()], answerStore });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.id)).toEqual(['answer-abc', 'ses_one']);
    expect(cards[0]).toMatchObject({
      labelKey: 'feed.answer.kicker',
      title: 'Ship the feed',
      body: 'It lists goals.',
      answeredComment: 'What does the feed show?',
      sessionId: 'ses_one',
      canPost: false,
    });
  });

  it('drops an answer whose card session is gone', async () => {
    const answerStore = memoryAnswerStore([{
      id: 'answer-abc',
      cardId: 'ses_gone',
      commentId: 'answer-abc:comment',
      comment: 'Old comment',
      text: 'Old reply',
      depth: 0,
      sourceSessionIds: [],
      createdAt: NOW - 500,
    }]);
    const { runtime } = harness({ sessions: [session()], answerStore });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.id)).toEqual(['ses_one']);
  });

});

describe('generateIdeas', () => {
  const ideaSession = session({ metadata: { openchamber: { linked_issues: [linkedIssue()] } } });

  it('keeps an idea that names a real session and linked issue', async () => {
    const ideaStore = memoryIdeaStore();
    const answer = JSON.stringify({
      ideas: [{
        title: 'Decide the empty state',
        body: 'Pick the words the feed shows when nothing is there yet.',
        sourceSessionId: 'ses_one',
        issueId: 'acme/app#12',
      }],
    });
    const { runtime, state } = harness({ sessions: [ideaSession], generated: { text: answer }, ideaStore });
    const result = await runtime.generateIdeas();
    expect(result.cached).toBe(false);
    const ideaCard = result.cards.find((card) => card.labelKey === 'feed.idea.kicker');
    expect(ideaCard).toMatchObject({
      labelKey: 'feed.idea.kicker',
      title: 'Decide the empty state',
      body: 'Pick the words the feed shows when nothing is there yet.',
      sessionId: 'ses_one',
      issue: { identifier: '#12', title: 'Empty feed has no next step' },
    });
    expect(state.generateCalls[0].prompt).toContain('acme/app#12');
    expect(state.generateCalls[0].prompt).toContain('Empty feed has no next step');
  });

  it('drops an idea that names a session outside the source list', async () => {
    const ideaStore = memoryIdeaStore();
    const answer = JSON.stringify({
      ideas: [{ title: 'Invented', body: 'Not from the list.', sourceSessionId: 'ses_made_up', issueId: '' }],
    });
    const { runtime } = harness({ sessions: [ideaSession], generated: { text: answer }, ideaStore });
    const result = await runtime.generateIdeas();
    expect(result.cards.some((card) => card.id.startsWith('idea-'))).toBe(false);
  });

  it('serves a fresh generation without calling the model', async () => {
    const ideaStore = memoryIdeaStore({
      generatedAt: NOW - 60_000,
      ideas: [{
        id: 'idea-abc',
        fingerprint: 'fp',
        title: 'Stored idea',
        body: 'Still fresh.',
        sourceSessionId: 'ses_one',
        sourceSessionTitle: 'Ship the feed',
        sourceIssue: null,
        createdAt: NOW - 60_000,
      }],
    });
    const { runtime, state } = harness({ sessions: [ideaSession], ideaStore });
    const result = await runtime.generateIdeas();
    expect(result.cached).toBe(true);
    expect(result.cards.find((card) => card.id === 'idea-abc')).toMatchObject({ title: 'Stored idea', body: 'Still fresh.' });
    expect(state.generateCalls).toHaveLength(0);
    expect(state.describeCalls).toHaveLength(0);
  });

  it('defers when the small model is the session model on a local endpoint', async () => {
    const localSession = session({ model: { providerID: 'local', id: 'small' } });
    const { runtime } = harness({
      sessions: [localSession],
      describe: { localEndpoint: true, hasLogin: true, providerID: 'local', modelID: 'small' },
      ideaStore: memoryIdeaStore(),
    });
    await expectStatus(runtime.generateIdeas(), 409, 'feed-deferred');
  });

  it('reports an unreadable model answer without replacing the cache', async () => {
    const ideaStore = memoryIdeaStore();
    const { runtime } = harness({ sessions: [ideaSession], generated: { text: 'not json' }, ideaStore });
    await expectStatus(runtime.generateIdeas(), 502, 'feed-generation-failed');
    await expect(ideaStore.read()).resolves.toMatchObject({ generatedAt: 0, ideas: [] });
  });
});

describe('delegated cards', () => {
  const delegatedSeed = (overrides = {}) => ({
    id: 'delegated-abc',
    fingerprint: 'fp-del',
    title: 'Event-driven delegator',
    body: 'The feed gains cards written from session signals.',
    directoryLabel: 'openchamber',
    sources: [{ id: 'ses_one', title: 'Ship the feed' }],
    createdAt: NOW - 1_000,
    updatedAt: NOW - 1_000,
    lastSignalAt: NOW - 1_000,
    ...overrides,
  });

  const memoryDelegatedStore = (cards = []) => ({
    async read() {
      return { cards: cards.map((card) => ({ ...card, sources: card.sources.map((source) => ({ ...source })) })) };
    },
    async add(card) {
      cards = [...cards, card];
      return { ok: true, card };
    },
    async touch(id) {
      const card = cards.find((entry) => entry.id === id);
      if (!card) return null;
      card.updatedAt = NOW;
      return { ...card };
    },
  });

  it('shows a delegated card with or without a source session', async () => {
    const delegatedStore = memoryDelegatedStore([
      delegatedSeed(),
      delegatedSeed({ id: 'delegated-none', fingerprint: 'fp-none', sources: [] }),
    ]);
    const { runtime } = harness({ sessions: [session()], delegatedStore });
    const { cards } = await runtime.getCards();
    expect(cards.map((card) => card.id)).toEqual(['ses_one', 'delegated-abc', 'delegated-none']);
    expect(cards[1]).toMatchObject({
      labelKey: 'feed.delegated.kicker',
      sessionId: 'ses_one',
      sessionTitle: '',
      canPost: false,
      sources: [{ sessionId: 'ses_one', title: 'Ship the feed' }],
    });
    expect(cards[2]).toMatchObject({ sessionId: '', sources: undefined });
  });

  it('answers a comment from the card alone, even when the reading asks for work', async () => {
    const delegatedStore = memoryDelegatedStore([delegatedSeed({ sources: [] })]);
    const { runtime, state } = harness({
      sessions: [session()],
      delegatedStore,
      generated: answerModel('ask'),
    });
    await runtime.getCards();
    const result = await runtime.postComment('delegated-abc', { text: 'Why this card?' });
    expect(result).toEqual({ action: 'answer' });
    expect(state.prompts).toHaveLength(0);
    expect(state.agentSwitches).toHaveLength(0);
    const rows = state.store.readComments('delegated-abc');
    expect(rows.map((row) => ({ role: row.role, text: row.text, outcome: row.outcome }))).toEqual([
      { role: 'user', text: 'Why this card?', outcome: 'answered' },
      { role: 'assistant', text: 'The feed already lists goals.', outcome: null },
    ]);
  });

  it('reads a delegated card conversation from its own log alone', async () => {
    const delegatedStore = memoryDelegatedStore([delegatedSeed({ sources: [] })]);
    const { runtime, state } = harness({ sessions: [session()], delegatedStore });
    await runtime.getCards();
    state.store.appendComments('delegated-abc', [
      { id: 'cmt-1', role: 'user', text: 'Why this card?', at: NOW - 500, outcome: 'answered' },
    ]);
    const result = await runtime.getComments('delegated-abc');
    expect(result).toMatchObject({ running: false });
    expect(result).not.toHaveProperty('sessionId');
    expect(result.messages.map((message) => message.id)).toEqual(['cmt-1']);
  });

  it('refuses media on a delegated card', async () => {
    const delegatedStore = memoryDelegatedStore([delegatedSeed()]);
    const { runtime } = harness({ sessions: [session()], delegatedStore });
    await runtime.getCards();
    await expectStatus(runtime.getMedia('delegated-abc'), 404, 'unsupported-card-action');
  });
});

describe('createCard', () => {
  const memoryDelegatedStore = (cards = []) => ({
    async read() {
      return { cards: cards.map((card) => ({ ...card, sources: (card.sources ?? []).map((source) => ({ ...source })) })) };
    },
    async add(card) {
      cards = [...cards, card];
      return { ok: true, card };
    },
    async touch(id) {
      const card = cards.find((entry) => entry.id === id);
      if (!card) return null;
      card.updatedAt = NOW;
      return { ...card };
    },
  });

  const authoredAnswer = (startSession = true) => JSON.stringify({
    title: 'The note becomes a card',
    body: 'What the reader wrote now stands on its own.',
    startSession,
  });
  const setupAnswer = ({ projectId = '', modelProviderID = '', modelID = '', agent = '' } = {}) => (input) => {
    if (input.system?.includes('which configured project')) {
      return { text: JSON.stringify({ projectId }) };
    }
    if (input.system?.includes('model and agent that should start')) {
      return { text: JSON.stringify({ modelProviderID, modelID, agent }) };
    }
    return { text: authoredAnswer(true) };
  };

  it('writes one card from the note alone and answers with the refreshed list', async () => {
    const delegatedStore = memoryDelegatedStore();
    const { runtime, state } = harness({
      sessions: [session()],
      delegatedStore,
      generated: { text: authoredAnswer() },
    });
    const result = await runtime.createCard('A thought to keep');
    expect(result.cards.map((card) => card.id)).toEqual([expect.stringMatching(/^authored-/), 'ses_one']);
    expect(result.card).toMatchObject({
      labelKey: 'feed.authored.kicker',
      title: 'The note becomes a card',
      body: 'What the reader wrote now stands on its own.',
      sessionId: 'ses_card',
      canPost: false,
      canShowMedia: false,
    });
    // The note is the whole brief: no session material reaches the model.
    expect(state.generateCalls[0].prompt).toContain('A thought to keep');
    expect(state.generateCalls[0].prompt).not.toContain('Ship the feed');
    expect(state.generateCalls).toHaveLength(1);
    expect(state.sessionCreates).toHaveLength(1);
    expect(state.sessionCreates[0]).toMatchObject({ title: 'The note becomes a card', location: { directory: '/work/openchamber' } });
    expect(state.prompts).toEqual([{ sessionID: 'ses_card', text: 'A thought to keep' }]);
    expect(state.sessionCreatedEvents).toMatchObject([{ sessionID: 'ses_card', directory: '/work/openchamber' }]);
    expect(state.store.readCards([result.card.id]).has(result.card.id)).toBe(true);
  });

  it('keeps a card-only note out of sessions and setup calls', async () => {
    const delegatedStore = memoryDelegatedStore();
    const { runtime, state } = harness({
      sessions: [session()],
      delegatedStore,
      selectionFeedbackStore: {
        recent: async () => { throw new Error('feedback should not be read'); },
        record: async () => ({}),
      },
      projects: [{ id: 'proj_feed', path: '/work/openchamber', label: 'Feed app' }],
      catalogs: {
        models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle' }],
        agents: [{ id: 'build', name: 'Build' }],
      },
      generated: { text: authoredAnswer(false) },
    });
    const result = await runtime.createCard('A thought to keep');
    expect(result.card).toMatchObject({
      labelKey: 'feed.authored.kicker',
      title: 'The note becomes a card',
      body: 'What the reader wrote now stands on its own.',
      sessionId: '',
      canPost: false,
      canShowMedia: false,
    });
    expect(result.card.selection).toBeUndefined();
    expect(result.card.sources).toBeUndefined();
    expect(state.generateCalls).toHaveLength(1);
    expect(state.sessionCreates).toEqual([]);
    expect(state.prompts).toEqual([]);
    expect(state.sessionCreatedEvents).toEqual([]);
    const stored = await delegatedStore.read();
    expect(stored.cards).toHaveLength(1);
    expect(stored.cards[0]).toMatchObject({ id: result.card.id, askable: false });
    expect(stored.cards[0].sources).toEqual([]);
    expect(stored.cards[0].selection).toBeUndefined();
  });

  it('treats a missing or unreadable start-session decision as card-only', async () => {
    const missing = harness({
      delegatedStore: memoryDelegatedStore(),
      generated: { text: JSON.stringify({ title: 'A title', body: 'A body' }) },
    });
    const missingResult = await missing.runtime.createCard('A thought');
    expect(missing.state.generateCalls).toHaveLength(1);
    expect(missing.state.sessionCreates).toEqual([]);
    expect(missingResult.card.sessionId).toBe('');

    const unreadable = harness({
      delegatedStore: memoryDelegatedStore(),
      generated: { text: JSON.stringify({ title: 'A title', body: 'A body', startSession: 'true' }) },
    });
    const unreadableResult = await unreadable.runtime.createCard('A thought');
    expect(unreadable.state.sessionCreates).toEqual([]);
    expect(unreadableResult.card.sessionId).toBe('');
  });

  it('keeps the card usable when the feed list cannot be rebuilt', async () => {
    const delegatedStore = memoryDelegatedStore();
    const { runtime } = harness({
      sessions: [session()],
      delegatedStore,
      listFails: true,
      generated: { text: authoredAnswer() },
    });
    const result = await runtime.createCard('A thought to keep');
    expect(result.cards).toBeUndefined();
    expect(result.card).toMatchObject({ labelKey: 'feed.authored.kicker', title: 'The note becomes a card' });
  });

  it('refuses an empty note before the model is called', async () => {
    const { runtime, state } = harness({ delegatedStore: memoryDelegatedStore() });
    await expectStatus(runtime.createCard('   '), 400, 'context-required');
    expect(state.generateCalls).toHaveLength(0);
    expect(state.describeCalls).toHaveLength(0);
  });

  it('refuses a note that outruns the limit before the model is called', async () => {
    const { runtime, state } = harness({ delegatedStore: memoryDelegatedStore() });
    await expectStatus(runtime.createCard('x'.repeat(4_001)), 400, 'context-too-long');
    expect(state.generateCalls).toHaveLength(0);
  });

  it('reports a missing or logged-out small model', async () => {
    const missing = harness({ describe: null, delegatedStore: memoryDelegatedStore() });
    await expectStatus(missing.runtime.createCard('A note'), 404, 'small-model-unavailable');

    const loggedOut = harness({ describe: { localEndpoint: false, hasLogin: false }, delegatedStore: memoryDelegatedStore() });
    await expectStatus(loggedOut.runtime.createCard('A note'), 503, 'small-model-unavailable');
  });

  it('stores nothing when the model answer is unreadable', async () => {
    const delegatedStore = memoryDelegatedStore();
    const { runtime } = harness({ delegatedStore, generated: { text: 'not json' } });
    await expectStatus(runtime.createCard('A note'), 502, 'feed-generation-failed');
    await expect(delegatedStore.read()).resolves.toMatchObject({ cards: [] });

    const partial = harness({ delegatedStore: memoryDelegatedStore(), generated: { text: JSON.stringify({ title: 'Only a title' }) } });
    await expectStatus(partial.runtime.createCard('A note'), 502, 'feed-generation-failed');
  });

  it('deduces project, model and agent from feedback and sends the note verbatim', async () => {
    const delegatedStore = memoryDelegatedStore();
    const feedbackStore = {
      recent: async () => [{
        cardId: 'authored-earlier',
        kept: false,
        note: 'An earlier note about the feed',
        selection: { projectId: 'proj_feed', directory: '/work/openchamber', projectLabel: 'Feed app', model: null, agent: { id: 'build', name: 'Build' } },
      }],
      record: async () => ({}),
    };
    const { runtime, state } = harness({
      delegatedStore,
      selectionFeedbackStore: feedbackStore,
      projects: [{ id: 'proj_feed', path: '/work/openchamber', label: 'Feed app' }],
      catalogs: {
        models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle' }],
        agents: [{ id: 'build', name: 'Build' }],
      },
      generated: setupAnswer({ projectId: 'proj_feed', modelProviderID: 'opencode', modelID: 'big-pickle', agent: 'build' }),
    });
    const result = await runtime.createCard('Plan the next feed change');
    expect(state.generateCalls).toHaveLength(3);
    expect(state.generateCalls.some((call) => call.prompt.includes('An earlier note about the feed'))).toBe(true);
    expect(state.sessionCreates[0]).toMatchObject({
      location: { directory: '/work/openchamber' },
      model: { providerID: 'opencode', id: 'big-pickle' },
      agent: 'build',
    });
    expect(state.prompts).toEqual([{ sessionID: 'ses_card', text: 'Plan the next feed change' }]);
    expect(result.card.selection).toMatchObject({
      projectId: 'proj_feed',
      directory: '/work/openchamber',
      projectLabel: 'Feed app',
      model: { providerID: 'opencode', id: 'big-pickle' },
      agent: { id: 'build', name: 'Build' },
    });
  });

  it('falls back to defaults when a deduced choice is not in the catalogues', async () => {
    const { runtime, state } = harness({
      delegatedStore: memoryDelegatedStore(),
      projects: [{ id: 'proj_feed', path: '/work/openchamber', label: 'Feed app' }],
      catalogs: {
        models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle' }],
        agents: [{ id: 'build', name: 'Build' }],
      },
      generated: setupAnswer({ projectId: 'missing', modelProviderID: 'opencode', modelID: 'missing', agent: 'missing' }),
    });
    await runtime.createCard('A note');
    expect(state.sessionCreates[0]).toMatchObject({ location: { directory: '/work/openchamber' } });
    expect(state.sessionCreates[0]).not.toHaveProperty('model');
    expect(state.sessionCreates[0]).not.toHaveProperty('agent');
  });

  it('removes the session when the first prompt fails and stores no card', async () => {
    const delegatedStore = memoryDelegatedStore();
    const { runtime, state } = harness({
      delegatedStore,
      promptFails: true,
      generated: { text: authoredAnswer() },
    });
    await expect(runtime.createCard('A note')).rejects.toThrow('session prompt failed');
    expect(state.sessionRemoves).toEqual([{ sessionID: 'ses_card' }]);
    expect(state.sessionCreatedEvents).toEqual([]);
    await expect(delegatedStore.read()).resolves.toMatchObject({ cards: [] });
  });

  it('removes the session when the card store fails', async () => {
    const delegatedStore = {
      read: async () => ({ cards: [] }),
      add: async () => { throw new Error('store down'); },
      touch: async () => null,
    };
    const { runtime, state } = harness({
      delegatedStore,
      generated: { text: authoredAnswer() },
    });
    await expect(runtime.createCard('A note')).rejects.toThrow('store down');
    expect(state.sessionRemoves).toEqual([{ sessionID: 'ses_card' }]);
    expect(state.sessionCreatedEvents).toEqual([]);
  });

  it('records a Keep or Change answer for later cards', async () => {
    const recorded = [];
    const selectionFeedbackStore = {
      recent: async () => [],
      record: async (entry) => { recorded.push(entry); return entry; },
    };
    const delegatedStore = memoryDelegatedStore();
    const { runtime } = harness({
      delegatedStore,
      selectionFeedbackStore,
      generated: { text: authoredAnswer() },
    });
    const created = await runtime.createCard('A note');
    const selection = { ...created.card.selection, agent: { id: 'build', name: 'Build' } };
    await runtime.recordSelectionFeedback(created.card.id, { kept: false, selection });
    expect(recorded).toMatchObject([{
      cardId: created.card.id,
      kept: false,
      note: 'What the reader wrote now stands on its own.',
      selection,
    }]);
  });

  it('offers bounded picker options for a project', async () => {
    const { runtime } = harness({
      projects: [
        { id: 'proj_feed', path: '/work/openchamber', label: 'Feed app' },
        { id: 'proj_notes', path: '/work/notes', label: 'Notes' },
      ],
      catalogs: {
        models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle' }],
        agents: [{ id: 'build', name: 'Build' }],
      },
    });
    await expect(runtime.selectionOptions({ projectId: 'proj_notes' })).resolves.toMatchObject({
      projects: [{ id: 'proj_feed' }, { id: 'proj_notes' }],
      models: [{ providerID: 'opencode', id: 'big-pickle' }],
      agents: [{ id: 'build' }],
      selection: { projectId: 'proj_notes', directory: '/work/notes' },
    });
  });

});

describe('card chat and agent spin-up', () => {
  it('answers preview card chat with small model using preview context and stays in the card thread', async () => {
    const answerStore = memoryAnswerStore();
    const { runtime, state } = harness({
      answerStore,
      generated: { text: JSON.stringify({ text: 'That preview runs branch preview-tpg at commit abc123.' }) },
    });
    const upserted = await runtime.upsertPreviewCard({
      url: 'https://abuncha-games--preview-tpg.web.app/tpg/',
      repo: 'lalonde302/abuncha-games-website',
      branch: 'preview-tpg',
      commitSha: 'abc123def456',
      title: 'TPG preview: preview-tpg',
    });

    const result = await runtime.postComment(upserted.cardId, {
      text: 'Which branch is deployed here?',
      mode: 'chat',
    });

    expect(result).toEqual({ action: 'answer' });
    expect(state.sessionCreates).toEqual([]);
    expect(state.prompts).toEqual([]);
    expect(await answerStore.read()).toEqual([]);
    expect(state.generateCalls).toHaveLength(1);
    expect(state.generateCalls[0].prompt).toContain('https://abuncha-games--preview-tpg.web.app/tpg/');
    expect(state.generateCalls[0].prompt).toContain('previewBranch: preview-tpg');
    expect(state.generateCalls[0].prompt).toContain('previewCommit: abc123def456');

    const log = await runtime.getComments(upserted.cardId);
    expect(log.running).toBe(false);
    expect(log.messages.map((message) => ({ role: message.role, text: message.text }))).toEqual([
      { role: 'user', text: 'Which branch is deployed here?' },
      { role: 'assistant', text: 'That preview runs branch preview-tpg at commit abc123.' },
    ]);
  });

  it('keeps chat mode on work cards inside the card thread instead of prompting the session', async () => {
    const answerStore = memoryAnswerStore();
    const { runtime, state } = harness({
      sessions: [session()],
      answerStore,
      generated: { text: JSON.stringify({ text: 'It updates the feed layout.' }) },
    });
    await runtime.getCards();

    const result = await runtime.postComment('ses_one', {
      text: 'Change this later maybe?',
      mode: 'chat',
    });

    expect(result).toEqual({ action: 'answer' });
    expect(state.prompts).toEqual([]);
    expect(await answerStore.read()).toEqual([]);
    expect(state.store.readComments('ses_one').map((row) => row.role)).toEqual(['user', 'assistant']);
  });

  it('spins up a new OpenChamber agent session from a preview card with card and chat context', async () => {
    const { runtime, state } = harness({
      projects: [
        { id: 'proj_tpg', path: '/work/TPG', label: 'TPG' },
        { id: 'proj_web', path: '/work/abuncha-games-website', label: 'abuncha-games-website' },
      ],
      catalogs: {
        models: [{ providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle' }],
        agents: [{ id: 'build', name: 'Build' }],
      },
      generated: (input) => {
        const system = String(input.system);
        if (system.includes('choose which configured project')) return { text: JSON.stringify({ projectId: 'proj_tpg' }) };
        if (system.includes('choose the model and agent')) {
          return { text: JSON.stringify({ modelProviderID: 'opencode', modelID: 'big-pickle', agent: 'build' }) };
        }
        return { text: JSON.stringify({ text: 'The joystick controls live in TPG.' }) };
      },
    });
    const upserted = await runtime.upsertPreviewCard({
      url: 'https://abuncha-games--preview-tpg.web.app/tpg/',
      repo: 'lalonde302/abuncha-games-website',
      branch: 'preview-tpg',
      commitSha: 'abc123def456',
      title: 'TPG preview: preview-tpg',
    });

    await runtime.postComment(upserted.cardId, { text: 'Where is the joystick?', mode: 'chat' });

    const launched = await runtime.postComment(upserted.cardId, {
      text: 'Fix the joystick deadzone on mobile',
      mode: 'agent',
    });

    expect(launched).toMatchObject({
      ok: true,
      action: 'ask',
      sessionId: 'ses_card',
      messageId: 'msg_sent',
    });
    expect(state.sessionCreates).toEqual([
      expect.objectContaining({
        title: 'Fix the joystick deadzone on mobile',
        location: { directory: '/work/TPG' },
        model: { providerID: 'opencode', id: 'big-pickle' },
        agent: 'build',
      }),
    ]);
    expect(state.prompts[0].sessionID).toBe('ses_card');
    expect(state.prompts[0].text).toContain('Fix the joystick deadzone on mobile');
    expect(state.prompts[0].text).toContain('https://abuncha-games--preview-tpg.web.app/tpg/');
    expect(state.prompts[0].text).toContain('Where is the joystick?');
    expect(state.sessionCreatedEvents).toEqual([
      expect.objectContaining({ sessionID: 'ses_card', directory: '/work/TPG', projectID: 'proj_tpg' }),
    ]);

    state.sessionsRef.current.push(session({
      id: 'ses_card',
      title: 'Fix the joystick deadzone on mobile',
      location: { directory: '/work/TPG' },
    }));
    const log = await runtime.getComments(upserted.cardId);
    expect(log.messages.find((message) => message.text === 'Fix the joystick deadzone on mobile')).toMatchObject({
      role: 'user',
      text: 'Fix the joystick deadzone on mobile',
      askedIn: { sessionId: 'ses_card', title: 'Fix the joystick deadzone on mobile' },
    });
  });
});
