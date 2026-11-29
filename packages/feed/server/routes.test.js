import { once } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { registerFeedRoutes } from './routes.js';

const createRouteRegistry = () => {
  const routes = new Map();

  return {
    app: {
      get(routePath, ...handlers) {
        routes.set(`GET ${routePath}`, handlers[handlers.length - 1]);
      },
      post(routePath, ...handlers) {
        routes.set(`POST ${routePath}`, handlers[handlers.length - 1]);
      },
    },
    getRoute(method, routePath) {
      return routes.get(`${method} ${routePath}`);
    },
  };
};

const createMockResponse = () => {
  let statusCode = 200;
  let body = null;
  let sentFile = null;

  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    setHeader() {},
    sendFile(filePath) {
      sentFile = filePath;
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    get sentFile() {
      return sentFile;
    },
  };
};

const run = async (handler, params = {}, query = {}) => {
  const res = createMockResponse();
  await handler({ params, query }, res);
  return res;
};

const runtime = (overrides = {}) => ({
  getCardsPage: async () => ({ cards: [], nextCursor: null }),
  generateUpdate: async () => ({ posts: [{ id: 'post-1', text: 'Done', generatedAt: 1, parentId: null }], cached: false }),
  getThreads: async () => ({ threads: [], cached: false }),
  generateIdeas: async () => ({ cards: [], nextCursor: null, generatedAt: 1, cached: false }),
  recordEngagement: async () => ({ recorded: false }),
  setCardLiked: async () => ({ ok: true, liked: true }),
  getActivity: async () => ({ groups: [], nextCursor: null }),
  getActivityGroup: async () => ({ group: { id: 'cmt-1', summaryKey: 'feed.activity.summary.intent.success' }, calls: [] }),
  clearActivity: async () => ({ cleared: 0 }),
  ...overrides,
});

describe('feed routes', () => {
  it('serves one page and passes the cursor through', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getCardsPage: async ({ cursor }) => {
          seen.push(cursor);
          return { cards: [{ sessionId: 'ses_one' }], nextCursor: 'next-page', reset: true };
        },
      }),
    });
    const res = await run(getRoute('GET', '/api/feed/cards'), {}, { cursor: 'page-one' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ cards: [{ sessionId: 'ses_one' }], nextCursor: 'next-page', reset: true });
    expect(seen).toEqual(['page-one']);
  });

  it('reports an unreadable cursor instead of starting a quiet new pass', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getCardsPage: async () => {
          throw Object.assign(new Error('the feed cursor is invalid'), {
            statusCode: 400,
            code: 'feed-invalid-cursor',
          });
        },
      }),
    });
    const res = await run(getRoute('GET', '/api/feed/cards'), {}, { cursor: 'broken' });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'the feed cursor is invalid', code: 'feed-invalid-cursor' });
  });

  it('generates suggestions and answers with the refreshed page', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        generateIdeas: async () => ({
          cards: [{ id: 'idea-abc' }],
          nextCursor: 'next-page',
          generatedAt: 2,
          cached: false,
        }),
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/ideas'));
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ cards: [{ id: 'idea-abc' }], nextCursor: 'next-page' });
  });

  it('creates a card from a note and answers with it and the refreshed list', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        createCard: async (context) => {
          seen.push(context);
          return { card: { id: 'authored-1' }, cards: [{ id: 'authored-1' }] };
        },
      }),
    });
    const res = createMockResponse();
    await getRoute('POST', '/api/feed/cards')({ body: { context: 'A note to keep' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ card: { id: 'authored-1' }, cards: [{ id: 'authored-1' }] });
    expect(seen).toEqual(['A note to keep']);
  });

  it('answers a created card alone when the list could not be rebuilt', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({ createCard: async () => ({ card: { id: 'authored-1' } }) }),
    });
    const res = await run(getRoute('POST', '/api/feed/cards'));
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ card: { id: 'authored-1' } });
  });

  it('reports a failed creation instead of an empty answer', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        createCard: async () => {
          throw Object.assign(new Error('no small model is configured'), { statusCode: 404, code: 'small-model-unavailable' });
        },
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/cards'));
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'no small model is configured', code: 'small-model-unavailable' });
  });

  it('reports a failed suggestion instead of an empty list', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        generateIdeas: async () => {
          throw Object.assign(new Error('the session model is in use'), { statusCode: 409, code: 'feed-deferred' });
        },
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/ideas'));
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'the session model is in use', code: 'feed-deferred' });
  });

  it('records engagement events', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        recordEngagement: async (events) => {
          seen.push(...events);
          return { recorded: true };
        },
      }),
    });
    const res = createMockResponse();
    await getRoute('POST', '/api/feed/engagement')(
      { body: { events: [{ sessionId: 'ses_one', kind: 'open' }] } },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ recorded: true });
    expect(seen).toEqual([{ sessionId: 'ses_one', kind: 'open' }]);
  });

  it('reports a failed composition instead of an empty feed', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getCardsPage: async () => {
          throw Object.assign(new Error('the session list is unavailable'), { statusCode: 502, code: 'sessions-unavailable' });
        },
      }),
    });
    const res = await run(getRoute('GET', '/api/feed/cards'));
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ error: 'the session list is unavailable', code: 'sessions-unavailable' });
  });

  it('serves the card posts', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, { feedRuntime: runtime() });
    const res = await run(getRoute('POST', '/api/feed/cards/:cardId/update'), { cardId: 'ses_one' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ posts: [{ id: 'post-1', text: 'Done', generatedAt: 1, parentId: null }], cached: false });
  });

  it('rejects a malformed card id before the runtime runs', async () => {
    const { app, getRoute } = createRouteRegistry();
    let called = 0;
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        generateUpdate: async () => {
          called += 1;
          return { posts: [], cached: false };
        },
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/cards/:cardId/update'), { cardId: '../etc/passwd' });
    expect(res.statusCode).toBe(404);
    expect(called).toBe(0);
  });

  it('reports a deferred update as a conflict', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        generateUpdate: async () => {
          throw Object.assign(new Error('the session model is in use'), { statusCode: 409, code: 'feed-deferred' });
        },
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/cards/:cardId/update'), { cardId: 'ses_one' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'the session model is in use', code: 'feed-deferred' });
  });

  it('falls back to a 500 for a failure without a status', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getCardsPage: async () => {
          throw new Error('boom');
        },
      }),
    });
    const res = await run(getRoute('GET', '/api/feed/cards'));
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'boom' });
  });

  it('serves the answer a comment produced, and an ask as an ask', async () => {
    const { app, getRoute } = createRouteRegistry();
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        postComment: async () => ({
          action: 'answer',
          cards: [{ id: 'answer-abc', labelKey: 'feed.answer.kicker', body: 'It lists goals.' }],
        }),
      }),
    });
    const handler = getRoute('POST', '/api/feed/cards/:cardId/comments');
    const answered = createMockResponse();
    await handler(
      { params: { cardId: 'ses_one' }, body: { text: 'What changed?' } },
      answered,
    );
    expect(answered.statusCode).toBe(200);
    expect(answered.body.action).toBe('answer');
    expect(answered.body.cards[0]).toMatchObject({ id: 'answer-abc' });

    const { app: askApp, getRoute: getAskRoute } = createRouteRegistry();
    registerFeedRoutes(askApp, {
      feedRuntime: runtime({ postComment: async () => ({ ok: true, action: 'ask', sessionId: 'ses_one' }) }),
    });
    const asked = createMockResponse();
    await getAskRoute('POST', '/api/feed/cards/:cardId/comments')(
      { params: { cardId: 'ses_one' }, body: { text: 'Add a header' } },
      asked,
    );
    expect(asked.body).toMatchObject({ ok: true, action: 'ask' });
  });

  it('refuses a comment on a malformed card id before the runtime runs', async () => {
    const { app, getRoute } = createRouteRegistry();
    let called = 0;
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        postComment: async () => {
          called += 1;
          return { ok: true, action: 'ask' };
        },
      }),
    });
    const res = await run(getRoute('POST', '/api/feed/cards/:cardId/comments'), { cardId: '../etc/passwd' });
    expect(res.statusCode).toBe(404);
    expect(called).toBe(0);
  });

  it('takes any card id on the comment routes', async () => {
    const { app, getRoute } = createRouteRegistry();
    const posted = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        postComment: async (cardId, body) => {
          posted.push([cardId, body]);
          return { action: 'answer' };
        },
        getComments: async (cardId) => ({ running: false, messages: [], sessionId: cardId }),
      }),
    });
    const handler = getRoute('POST', '/api/feed/cards/:cardId/comments');
    const postedResponse = createMockResponse();
    await handler({ params: { cardId: 'idea-abc' }, body: { text: 'Why this idea?' } }, postedResponse);
    expect(postedResponse.statusCode).toBe(200);
    expect(postedResponse.body).toEqual({ action: 'answer' });
    expect(posted).toEqual([['idea-abc', { text: 'Why this idea?' }]]);

    const read = await run(getRoute('GET', '/api/feed/cards/:cardId/comments'), { cardId: 'idea-abc' });
    expect(read.statusCode).toBe(200);
    expect(read.body).toMatchObject({ running: false, sessionId: 'idea-abc' });
  });

  it('passes the activity filters through and rejects an unknown kind', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getActivity: async (input) => {
          seen.push(input);
          return { groups: [], nextCursor: null };
        },
      }),
    });
    const handler = getRoute('GET', '/api/feed/activity');
    const res = await run(handler, {}, { limit: '10', before: '9', kind: 'intent,answer', cardId: 'ses_one' });
    expect(res.statusCode).toBe(200);
    expect(seen).toEqual([{ limit: '10', before: '9', kinds: ['intent', 'answer'], cardId: 'ses_one' }]);

    const rejected = await run(handler, {}, { kind: 'not-a-kind' });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body.code).toBe('feed-invalid-kind');

    const badCard = await run(handler, {}, { cardId: '../etc/passwd' });
    expect(badCard.statusCode).toBe(400);
    expect(badCard.body.code).toBe('feed-invalid-card');
    expect(seen).toHaveLength(1);
  });

  it('serves one activity group and keeps a missing group a 404', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getActivityGroup: async (groupId) => {
          seen.push(groupId);
          if (groupId === 'cmt-missing') {
            throw Object.assign(new Error('that activity was not found'), {
              statusCode: 404,
              code: 'trace-not-found',
            });
          }
          return { group: { id: groupId, summaryKey: 'feed.activity.summary.intent.success' }, calls: [] };
        },
      }),
    });
    const handler = getRoute('GET', '/api/feed/activity/:groupId');
    const found = await run(handler, { groupId: 'cmt-1' });
    expect(found.statusCode).toBe(200);
    expect(found.body.group.id).toBe('cmt-1');

    const missing = await run(handler, { groupId: 'cmt-missing' });
    expect(missing.statusCode).toBe(404);
    expect(missing.body.code).toBe('trace-not-found');

    const invalid = await run(handler, { groupId: '../etc/passwd' });
    expect(invalid.statusCode).toBe(404);
    expect(seen).toEqual(['cmt-1', 'cmt-missing']);
  });

  it('clears the activity log, scoped to a card when asked', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({ clearActivity: async (cardId) => {
        seen.push(cardId);
        return { cleared: 12 };
      } }),
    });
    const res = await run(getRoute('POST', '/api/feed/activity/clear'), {}, { cardId: 'ses_one' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ cleared: 12 });
    expect(seen).toEqual(['ses_one']);

    const all = await run(getRoute('POST', '/api/feed/activity/clear'));
    expect(all.statusCode).toBe(200);
    expect(seen).toEqual(['ses_one', '']);

    const bad = await run(getRoute('POST', '/api/feed/activity/clear'), {}, { cardId: '../etc/passwd' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body.code).toBe('feed-invalid-card');
    expect(seen).toHaveLength(2);
  });

  it('serves the media bytes the runtime validated, and 404s without media', async () => {
    const { app, getRoute } = createRouteRegistry();
    const filePath = '/work/openchamber/.openchamber/screenshots/shot.png';
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getMedia: async () => ({ media: { path: filePath } }),
      }),
    });
    const handler = getRoute('GET', '/api/feed/cards/:cardId/media/file');
    const res = await run(handler, { cardId: 'ses_one' });
    expect(res.statusCode).toBe(200);
    expect(res.sentFile).toBe(filePath);

    const { app: emptyApp, getRoute: getEmptyRoute } = createRouteRegistry();
    registerFeedRoutes(emptyApp, {
      feedRuntime: runtime({ getMedia: async () => ({ media: null }) }),
    });
    const missing = await run(getEmptyRoute('GET', '/api/feed/cards/:cardId/media/file'), { cardId: 'ses_one' });
    expect(missing.statusCode).toBe(404);
  });

  it('refuses the Supabase webhook before the runtime sees it in enterprise mode', async () => {
    const { app, getRoute } = createRouteRegistry();
    let called = 0;
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        ingestSupabaseVideo: async () => {
          called += 1;
          return { ok: true, created: true };
        },
      }),
      isEnterpriseMode: () => true,
    });
    const res = createMockResponse();
    await getRoute('POST', '/api/feed/supabase-video')(
      { headers: { 'x-oc-signature': 'sha256=whatever' }, rawBody: Buffer.from('{}'), body: {} },
      res,
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('enterprise_mode');
    expect(called).toBe(0);
  });

  it('passes the raw body and signature through to the ingest', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        ingestSupabaseVideo: async (input) => {
          seen.push(input);
          return { ok: true, created: true };
        },
      }),
    });
    const res = createMockResponse();
    const rawBody = Buffer.from('{"type":"INSERT"}');
    await getRoute('POST', '/api/feed/supabase-video')(
      { headers: { 'x-oc-signature': 'sha256=abc' }, rawBody, body: { type: 'INSERT' } },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, created: true });
    expect(seen).toEqual([{ rawBody, signature: 'sha256=abc', body: { type: 'INSERT' } }]);
  });

  it('streams a partial video range with its upstream headers', async () => {
    const { app, getRoute } = createRouteRegistry();
    const seen = [];
    registerFeedRoutes(app, {
      feedRuntime: runtime({
        getSupabaseVideoAsset: async (input) => {
          seen.push(input);
          return {
            status: 206,
            headers: new Headers({
              'accept-ranges': 'bytes',
              'content-type': 'video/mp4',
              'content-range': 'bytes 0-2/3',
            }),
            body: new Response(Buffer.from([1, 2, 3])).body,
          };
        },
      }),
    });
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = {};
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.setHeader = (name, value) => {
      res.headers[name.toLowerCase()] = value;
    };
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    const finished = once(res, 'finish');
    await getRoute('GET', '/api/feed/cards/:cardId/media/video')(
      { params: { cardId: 'recording-abc' }, headers: { range: 'bytes=0-2' } },
      res,
    );
    await finished;
    expect(seen).toEqual([{ cardId: 'recording-abc', kind: 'video', range: 'bytes=0-2' }]);
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 0-2/3');
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
  });
});
