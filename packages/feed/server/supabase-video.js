// Ingress for recordings uploaded to an allowlisted Supabase Storage bucket.
// The webhook is self-authenticated with an HMAC over its raw body, and every
// byte it later serves comes from a URL this module builds from server config.
// No URL, token, or bucket name from the request is ever trusted.

import { createHmac, timingSafeEqual } from 'node:crypto';

import { hashString } from './compose.js';
import { asNonEmptyString, isPlainObject } from './guards.js';

export const SUPABASE_VIDEO_WEBHOOK_PATH = '/api/feed/supabase-video';

const PROJECT_REF_PATTERN = /^[a-z]{20}$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_OBJECT_PATH_LENGTH = 512;
const MAX_OBJECT_BYTES = 100 * 1024 * 1024;
const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i;

class SupabaseVideoError extends Error {
  constructor(statusCode, message, code) {
    super(message);
    this.name = 'SupabaseVideoError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const fail = (statusCode, message, code) => {
  throw new SupabaseVideoError(statusCode, message, code);
};

const readConfig = (env) => {
  const secret = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_WEBHOOK_SECRET) ?? '';
  const projectRef = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_PROJECT_REF) ?? '';
  const bucket = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_BUCKET) ?? '';
  if (secret.length < 16 || !PROJECT_REF_PATTERN.test(projectRef) || !BUCKET_PATTERN.test(bucket)) {
    fail(503, 'Supabase video cards are not configured', 'feed-supabase-video-unconfigured');
  }
  return { secret, projectRef, bucket };
};

const verifyWebhookSignature = ({ rawBody, signature, secret }) => {
  const match = SIGNATURE_PATTERN.exec(asNonEmptyString(signature) ?? '');
  if (!match || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    fail(401, 'the webhook signature is invalid', 'feed-supabase-video-unauthorized');
  }
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const provided = Buffer.from(match[1], 'hex');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    fail(401, 'the webhook signature is invalid', 'feed-supabase-video-unauthorized');
  }
};

const readObjectPath = (value, bucket) => {
  const objectPath = asNonEmptyString(value) ?? '';
  if (!objectPath || objectPath.length > MAX_OBJECT_PATH_LENGTH || objectPath.includes('\\')) return '';
  const segments = objectPath.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || !PATH_SEGMENT_PATTERN.test(segment))) return '';
  return bucket && segments[0] !== bucket ? '' : objectPath;
};

const readTimestamp = (value) => {
  const time = Date.parse(asNonEmptyString(value) ?? '');
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const titleFromPath = (objectPath) => {
  const name = objectPath.split('/').pop() ?? '';
  const stem = name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const words = stem.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Recording';
};

const posterFromPath = (objectPath) => {
  const stem = objectPath.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const withoutTimestamp = stem.replace(/_20\d{6}T\d{6}Z$/, '');
  return `${withoutTimestamp}_poster.png`;
};

/** The webhook record, reduced to the fields a card needs. */
export const normalizeWebhookRecord = ({ body, bucket }) => {
  if (!isPlainObject(body)) fail(400, 'the webhook body is not an object', 'feed-supabase-video-invalid');
  if (body.type !== 'INSERT' || body.schema !== 'storage' || body.table !== 'objects') {
    fail(400, 'the webhook event is not a storage insert', 'feed-supabase-video-invalid');
  }
  const record = body.record;
  if (!isPlainObject(record) || record.bucket_id !== bucket) {
    fail(400, 'the webhook event is not from the configured bucket', 'feed-supabase-video-invalid');
  }
  const objectPath = readObjectPath(record.name, '');
  const mimetype = asNonEmptyString(record?.metadata?.mimetype) ?? '';
  const size = Number(record?.metadata?.size ?? 0);
  const createdAt = readTimestamp(record.created_at);
  if (!objectPath || !mimetype.startsWith('video/') || !Number.isFinite(size) || size < 0 || size > MAX_OBJECT_BYTES || !createdAt) {
    fail(400, 'the webhook event is not a supported video', 'feed-supabase-video-invalid');
  }
  const fingerprint = `${bucket}/${objectPath}`;
  const id = `recording-${hashString(fingerprint)}`;
  return {
    card: {
      id,
      fingerprint,
      labelKey: 'feed.recording.kicker',
      title: titleFromPath(objectPath),
      body: fingerprint,
      directoryLabel: bucket,
      sources: [],
      createdAt,
      updatedAt: createdAt,
      lastSignalAt: createdAt,
      video: { objectPath, posterPath: posterFromPath(objectPath) },
    },
    fingerprint,
  };
};

const objectUrl = ({ projectRef, bucket, objectPath }) => {
  const path = objectPath.split('/').map(encodeURIComponent).join('/');
  return `https://${projectRef}.supabase.co/storage/v1/object/public/${encodeURIComponent(bucket)}/${path}`;
};

/**
 * Owns the Supabase video source: the shared secret, the bucket contract, the
 * card that one insert writes, and the range-aware read of its bytes.
 */
export const createSupabaseVideoIngest = ({
  delegatedStore,
  env = process.env,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) => {
  const ingest = async ({ rawBody, signature, body }) => {
    const config = readConfig(env);
    verifyWebhookSignature({ rawBody, signature, secret: config.secret });
    const { card } = normalizeWebhookRecord({ body, bucket: config.bucket });
    const stored = await delegatedStore.add(card);
    return { ok: true, created: stored.ok === true, card: stored.ok ? stored.card : stored.existing, at: now() };
  };

  const assetFor = async ({ cardId, kind, range }) => {
    if (kind !== 'video' && kind !== 'poster') {
      fail(400, 'the video asset is unknown', 'feed-supabase-video-invalid');
    }
    const config = readConfig(env);
    const stored = await delegatedStore.read();
    const card = stored.cards.find((entry) => entry.id === cardId);
    const objectPath = readObjectPath(card?.video?.[kind === 'poster' ? 'posterPath' : 'objectPath'], '');
    if (!objectPath) fail(404, 'the card has no video', 'feed-video-not-found');
    const response = await fetchImpl(objectUrl({ ...config, objectPath }), {
      headers: range ? { Range: range } : {},
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, headers: response.headers, body: response.body };
  };

  return { ingest, assetFor, readConfig: () => readConfig(env) };
};
