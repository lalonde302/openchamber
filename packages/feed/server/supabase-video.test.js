import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createSupabaseVideoIngest, normalizeWebhookRecord } from './supabase-video.js';

const SECRET = 'a-long-enough-shared-secret-for-tests';
const ENV = {
  OPENCHAMBER_FEED_SUPABASE_WEBHOOK_SECRET: SECRET,
  OPENCHAMBER_FEED_SUPABASE_PROJECT_REF: 'mgnlqijyiybmkzklyhxn',
  OPENCHAMBER_FEED_SUPABASE_BUCKET: 'tpg-demos',
};
const NOW = 1_700_000_000_000;

const body = (overrides = {}) => ({
  type: 'INSERT',
  schema: 'storage',
  table: 'objects',
  record: {
    bucket_id: 'tpg-demos',
    name: 'journeys/sauce_recovery/01_spot_and_chase_20261125T234228Z.mp4',
    created_at: '2026-11-25T23:42:28Z',
    metadata: { mimetype: 'video/mp4', size: 1024 },
    ...overrides,
  },
});

const signed = (payload) => {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return {
    rawBody,
    signature: `sha256=${createHmac('sha256', SECRET).update(rawBody).digest('hex')}`,
    body: payload,
  };
};

const store = () => {
  const cards = [];
  return {
    cards,
    add: async (card) => {
      if (cards.some((entry) => entry.id === card.id)) return { ok: false, existing: cards.find((entry) => entry.id === card.id) };
      cards.push(card);
      return { ok: true, card };
    },
    read: async () => ({ cards }),
  };
};

describe('Supabase video cards', () => {
  it('turns one video insert into a delegated recording card', () => {
    const { card } = normalizeWebhookRecord({ body: body(), bucket: 'tpg-demos' });
    expect(card).toMatchObject({
      id: expect.stringMatching(/^recording-/),
      labelKey: 'feed.recording.kicker',
      title: '01 spot and chase 20261125T234228Z',
      body: 'tpg-demos/journeys/sauce_recovery/01_spot_and_chase_20261125T234228Z.mp4',
      directoryLabel: 'tpg-demos',
      sources: [],
      video: {
        objectPath: 'journeys/sauce_recovery/01_spot_and_chase_20261125T234228Z.mp4',
        posterPath: 'journeys/sauce_recovery/01_spot_and_chase_poster.png',
      },
    });
  });

  it('rejects another bucket, a non-video, and a path that tries to escape', () => {
    expect(() => normalizeWebhookRecord({ body: body({ bucket_id: 'other' }), bucket: 'tpg-demos' })).toThrow();
    expect(() => normalizeWebhookRecord({ body: body({ metadata: { mimetype: 'image/png', size: 1 } }), bucket: 'tpg-demos' })).toThrow();
    expect(() => normalizeWebhookRecord({ body: body({ name: '../secret.mp4' }), bucket: 'tpg-demos' })).toThrow();
  });

  it('requires configuration before reading a signed webhook', async () => {
    const ingest = createSupabaseVideoIngest({ delegatedStore: store(), env: {} });
    await expect(ingest.ingest(signed(body()))).rejects.toMatchObject({
      statusCode: 503,
      code: 'feed-supabase-video-unconfigured',
    });
  });

  it('accepts the matching HMAC and refuses a changed body', async () => {
    const delegatedStore = store();
    const ingest = createSupabaseVideoIngest({ delegatedStore, env: ENV, now: () => NOW });
    const request = signed(body());
    await expect(ingest.ingest(request)).resolves.toMatchObject({ ok: true, created: true });
    await expect(ingest.ingest({ ...request, signature: `sha256=${'0'.repeat(64)}` })).rejects.toMatchObject({
      statusCode: 401,
      code: 'feed-supabase-video-unauthorized',
    });
    const changed = body({ name: 'journeys/sauce_recovery/02_other.mp4' });
    await expect(ingest.ingest({ ...signed(changed), signature: request.signature })).rejects.toMatchObject({ statusCode: 401 });
    expect(delegatedStore.cards).toHaveLength(1);
  });

  it('builds the public object URL from config and forwards Range', async () => {
    const delegatedStore = store();
    await delegatedStore.add(normalizeWebhookRecord({ body: body(), bucket: 'tpg-demos' }).card);
    const calls = [];
    const ingest = createSupabaseVideoIngest({
      delegatedStore,
      env: ENV,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(Buffer.from([1, 2, 3]), {
          status: 206,
          headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-2/3' },
        });
      },
    });
    const cardId = delegatedStore.cards[0].id;
    const asset = await ingest.assetFor({ cardId, kind: 'video', range: 'bytes=0-2' });
    expect(calls[0].url).toBe('https://mgnlqijyiybmkzklyhxn.supabase.co/storage/v1/object/public/tpg-demos/journeys/sauce_recovery/01_spot_and_chase_20261125T234228Z.mp4');
    expect(calls[0].init.headers.Range).toBe('bytes=0-2');
    expect(asset.status).toBe(206);
    expect(asset.headers.get('content-range')).toBe('bytes 0-2/3');
    await expect(ingest.assetFor({ cardId, kind: 'poster', range: '' })).resolves.toMatchObject({ status: 206 });
    await expect(ingest.assetFor({ cardId: 'missing', kind: 'video', range: '' })).rejects.toMatchObject({ statusCode: 404 });
  });
});
