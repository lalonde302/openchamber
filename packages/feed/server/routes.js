// Feed routes. Cards are composed by the runtime; a card's update is generated
// on demand when the card becomes visible. Failures keep their status so the
// surface can tell "nothing to show" from "we could not ask": a failed request
// is never an empty list.
//
// Every route addresses a card by its own id. The runtime loads the card and
// checks what it supports, so a suggestion and a work session take the same
// path here.

import { Readable } from 'node:stream';

import express from 'express';

import { asNonEmptyString } from './guards.js';

import { isFeedModelCallKind } from './trace.js';

import { SUPABASE_VIDEO_WEBHOOK_PATH } from './supabase-video.js';

// Card ids are URL-safe tokens (a session id, or a generated idea, question or
// reply id); anything else is rejected before it reaches the store.
const CARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// A trace group is a comment id, a card id, or a generated call id.
const ACTIVITY_GROUP_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

const readActivityCardId = (query) => {
  const raw = asNonEmptyString(query?.cardId);
  if (!raw) return '';
  if (!CARD_ID_PATTERN.test(raw)) {
    throw Object.assign(new Error('invalid card id'), {
      statusCode: 400,
      code: 'feed-invalid-card',
    });
  }
  return raw;
};

const readActivityKinds = (query) => {
  const raw = query?.kind;
  const values = (Array.isArray(raw) ? raw : [raw])
    .flatMap((value) => (asNonEmptyString(value) ?? '').split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  const unknown = values.find((value) => !isFeedModelCallKind(value));
  if (unknown) {
    throw Object.assign(new Error(`unknown activity kind: ${unknown}`), {
      statusCode: 400,
      code: 'feed-invalid-kind',
    });
  }
  return [...new Set(values)];
};

const respondError = (res, error, label) => {
  const rawStatus = Number(error?.statusCode);
  const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  if (statusCode >= 500) console.warn(`[feed] ${label} failed:`, error?.message ?? error);
  const body = { error: asNonEmptyString(error?.message) ?? 'the feed request failed' };
  const code = asNonEmptyString(error?.code);
  if (code) body.code = code;
  res.status(statusCode).json(body);
};

const readCardId = (req) => asNonEmptyString(req?.params?.cardId) ?? '';

const rejectCard = (res, req) => {
  if (CARD_ID_PATTERN.test(readCardId(req))) return false;
  res.status(404).json({ error: 'card not found' });
  return true;
};

/** Pass the upstream status and byte ranges through to the browser or shell. */
const streamAsset = (res, asset) => {
  res.status(asset.status);
  for (const name of [
    'accept-ranges', 'content-type', 'content-length', 'content-range', 'etag', 'last-modified',
  ]) {
    const value = asset.headers?.get?.(name);
    if (value) res.setHeader(name, value);
  }
  if (!asset.body) {
    res.end();
    return;
  }
  Readable.fromWeb(asset.body)
    .on('error', () => res.destroy())
    .pipe(res);
};

export function registerFeedRoutes(app, { feedRuntime, isEnterpriseMode = () => false }) {
  app.get('/api/feed/cards', async (req, res) => {
    try {
      const page = await feedRuntime.getCardsPage({ cursor: req?.query?.cursor });
      res.json(page);
    } catch (error) {
      respondError(res, error, 'cards');
    }
  });

  // One card written from a note the reader typed. The note is the whole brief;
  // the Small Model decides if it asks for a session. The answer carries the
  // created card and, when the feed could be rebuilt,
  // the refreshed card list; the card exists even when that list could not.
  app.post('/api/feed/cards', express.json({ limit: '32kb' }), async (req, res) => {
    try {
      res.json(await feedRuntime.createCard(req?.body?.context));
    } catch (error) {
      respondError(res, error, 'create');
    }
  });

  // CI publishes a deploy preview (e.g. Firebase Hosting preview channel) as a
  // feed card. Auth is a shared secret so GitHub Actions can post without a
  // user session.
  app.post('/api/feed/previews', express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const expected = asNonEmptyString(process.env.OPENCHAMBER_FEED_PREVIEW_SECRET);
      if (!expected) {
        res.status(503).json({ error: 'preview publishing is not configured', code: 'feed-preview-unconfigured' });
        return;
      }
      const header = String(req?.headers?.authorization ?? '');
      const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
      const token = bearer || asNonEmptyString(req?.headers?.['x-feed-preview-secret']) || '';
      if (!token || token !== expected) {
        res.status(401).json({ error: 'invalid preview token', code: 'feed-preview-unauthorized' });
        return;
      }
      if (typeof feedRuntime.upsertPreviewCard !== 'function') {
        res.status(501).json({ error: 'preview cards are not supported', code: 'feed-preview-unsupported' });
        return;
      }
      res.json(await feedRuntime.upsertPreviewCard(req?.body ?? {}));
    } catch (error) {
      respondError(res, error, 'preview upsert');
    }
  });

  // Pickers for correcting a card's setup: the configured projects and the
  // model/agent catalogues for one of them.
  app.get('/api/feed/selection-options', async (req, res) => {
    try {
      res.json(await feedRuntime.selectionOptions({ projectId: req?.query?.projectId }));
    } catch (error) {
      respondError(res, error, 'selection options');
    }
  });

  app.post('/api/feed/cards/:cardId/selection-feedback', express.json({ limit: '8kb' }), async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      res.json(await feedRuntime.recordSelectionFeedback(readCardId(req), req?.body ?? {}));
    } catch (error) {
      respondError(res, error, 'selection feedback');
    }
  });

  // Suggestions grounded in the user's own cards and linked issues. Generated
  // on demand and cached; the answer is the refreshed card list, because the
  // new suggestions join the same feed.
  app.post('/api/feed/ideas', async (req, res) => {
    try {
      const { cards, nextCursor } = await feedRuntime.generateIdeas({ force: req?.query?.force === '1' });
      res.json({ cards, nextCursor });
    } catch (error) {
      respondError(res, error, 'ideas');
    }
  });

  app.post('/api/feed/cards/:cardId/update', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      // `force=1` posts a new one even when the newest post is still current:
      // the voice or the model changed, and the surface asks for a new post.
      res.json(await feedRuntime.generateUpdate(readCardId(req), { force: req?.query?.force === '1' }));
    } catch (error) {
      respondError(res, error, 'update');
    }
  });

  // The card's own comment log, oldest first.
  app.get('/api/feed/cards/:cardId/comments', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      res.json(await feedRuntime.getComments(readCardId(req)));
    } catch (error) {
      respondError(res, error, 'comments');
    }
  });

  app.post('/api/feed/cards/:cardId/comments', express.json({ limit: '32kb' }), async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      res.json(await feedRuntime.postComment(readCardId(req), req?.body ?? {}));
    } catch (error) {
      respondError(res, error, 'comment');
    }
  });

  app.post('/api/feed/cards/:cardId/like', express.json({ limit: '8kb' }), async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      res.json(await feedRuntime.setCardLiked(readCardId(req), req?.body?.liked === true));
    } catch (error) {
      respondError(res, error, 'like');
    }
  });

  // What the feed surface did with the cards it was shown, for ordering the
  // next pass. Events are tiny and batched by the client.
  app.post('/api/feed/engagement', express.json({ limit: '32kb' }), async (req, res) => {
    try {
      res.json(await feedRuntime.recordEngagement(req?.body?.events));
    } catch (error) {
      respondError(res, error, 'engagement');
    }
  });

  // Stored processing summaries, newest first. This is a diagnostic read of
  // summaries the feed derived from its own calls; nothing here reaches a model
  // or a session.
  app.get('/api/feed/activity', async (req, res) => {
    try {
      const kinds = readActivityKinds(req?.query);
      const cardId = readActivityCardId(req?.query);
      res.json(await feedRuntime.getActivity({
        limit: req?.query?.limit,
        before: req?.query?.before,
        kinds,
        cardId,
      }));
    } catch (error) {
      respondError(res, error, 'activity');
    }
  });

  app.post('/api/feed/activity/clear', async (req, res) => {
    try {
      res.json(await feedRuntime.clearActivity(readActivityCardId(req?.query)));
    } catch (error) {
      respondError(res, error, 'activity clear');
    }
  });

  // One processing: every call in the group, oldest first, with full prompts.
  app.get('/api/feed/activity/:groupId', async (req, res) => {
    const groupId = asNonEmptyString(req?.params?.groupId) ?? '';
    if (!ACTIVITY_GROUP_PATTERN.test(groupId)) {
      res.status(404).json({ error: 'activity not found', code: 'trace-not-found' });
      return;
    }
    try {
      res.json(await feedRuntime.getActivityGroup(groupId));
    } catch (error) {
      respondError(res, error, 'activity detail');
    }
  });

  // The card's picture, when the session produced one: a lazy, cheap read.
  app.get('/api/feed/cards/:cardId/media', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      res.json(await feedRuntime.getMedia(readCardId(req)));
    } catch (error) {
      respondError(res, error, 'media');
    }
  });

  // The bytes. They come from here rather than /api/fs/raw because that route
  // resolves against the caller's active project, and the feed page has none:
  // the runtime already proved this file sits inside the session's directory.
  app.get('/api/feed/cards/:cardId/media/file', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      const { media } = await feedRuntime.getMedia(readCardId(req));
      const filePath = asNonEmptyString(media?.path);
      if (!filePath) {
        res.status(404).json({ error: 'no media' });
        return;
      }
      res.setHeader('Cache-Control', 'private, max-age=60');
      // `.openchamber` is a dot directory and `send` hides those by default;
      // this path was resolved and proven inside the session directory already.
      res.sendFile(filePath, { dotfiles: 'allow' });
    } catch (error) {
      respondError(res, error, 'media');
    }
  });

  // A Supabase Storage trigger POSTs here with an HMAC over its raw body. The
  // route is self-authenticated; UI auth is deliberately not in the chain.
  app.post(SUPABASE_VIDEO_WEBHOOK_PATH, express.json({
    limit: '32kb',
    verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); },
  }), async (req, res) => {
    if (isEnterpriseMode()) {
      res.status(403).json({
        error: 'Supabase video cards are blocked by enterprise mode',
        code: 'enterprise_mode',
      });
      return;
    }
    try {
      const header = req.headers?.['x-oc-signature'];
      const signature = Array.isArray(header) ? header[0] : header;
      res.json(await feedRuntime.ingestSupabaseVideo({
        rawBody: req.rawBody,
        signature,
        body: req.body,
      }));
    } catch (error) {
      respondError(res, error, 'supabase video');
    }
  });

  // The recording and its poster are read through this server. The URL is built
  // from server config, and Range is forwarded so the browser can seek.
  app.get('/api/feed/cards/:cardId/media/video', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      streamAsset(res, await feedRuntime.getSupabaseVideoAsset({
        cardId: readCardId(req),
        kind: 'video',
        range: req.headers?.range,
      }));
    } catch (error) {
      respondError(res, error, 'video');
    }
  });

  app.get('/api/feed/cards/:cardId/media/poster', async (req, res) => {
    if (rejectCard(res, req)) return;
    try {
      streamAsset(res, await feedRuntime.getSupabaseVideoAsset({
        cardId: readCardId(req),
        kind: 'poster',
        range: req.headers?.range,
      }));
    } catch (error) {
      respondError(res, error, 'poster');
    }
  });
}
