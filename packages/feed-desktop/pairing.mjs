import crypto from 'node:crypto';

import { normalizeServerOrigin } from './connection-policy.mjs';

/**
 * Pairing v2 link -> client token. The app accepts only direct candidates:
 * lan/tunnel addresses it can reach over HTTP. Relay-only links have no direct
 * address and are refused with a distinct code; this app owns no E2EE tunnel.
 * The one-time secret is sent only to the address printed by the server that
 * created the link, and the token is returned to the caller for encrypted
 * storage. Nothing here logs the secret or token.
 */

const MAX_LINK_LENGTH = 16_384;
const REDEEM_TIMEOUT_MS = 15_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{20,256}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_.-]{20,4096}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const readPayload = (encoded) => {
  if (encoded.length === 0 || encoded.length > MAX_LINK_LENGTH || !BASE64URL_PATTERN.test(encoded)) return null;
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

export const parsePairingLink = (value) => {
  const link = String(value ?? '').trim();
  if (link.length === 0 || link.length > MAX_LINK_LENGTH) return null;

  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'openchamber:' || url.hostname !== 'connect' || url.searchParams.get('v') !== '2') return null;

  const payload = readPayload(url.searchParams.get('p') ?? '');
  if (!payload || payload.v !== 2) return null;

  const pairingId = String(payload.pairingId ?? '');
  const secret = String(payload.secret ?? '');
  if (!ID_PATTERN.test(pairingId) || !SECRET_PATTERN.test(secret)) return null;
  if (payload.expiresAt) {
    const expires = Date.parse(String(payload.expiresAt));
    if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  }

  const candidates = (Array.isArray(payload.candidates) ? payload.candidates : [])
    .map((candidate) => {
      const type = String(candidate?.type ?? '');
      if (type !== 'lan' && type !== 'tunnel') return null;
      const origin = normalizeServerOrigin(candidate?.url);
      if (origin === null) return null;
      const priority = Number(candidate?.priority ?? 0);
      return { type, url: origin, priority: Number.isFinite(priority) ? priority : 0 };
    })
    .filter((candidate) => candidate !== null)
    .sort((left, right) => right.priority - left.priority);

  const label = String(payload.label ?? '').trim().slice(0, 80);
  const fingerprint = String(payload.fingerprint ?? '').trim().slice(0, 40);
  return {
    pairingId,
    secret,
    candidates,
    label: label.length > 0 ? label : null,
    fingerprint: fingerprint.length > 0 ? fingerprint : null,
  };
};

export const redeemPairing = async ({ link, installId, gate, fetchImpl = fetch, appVersion = '0.1.0' } = {}) => {
  const payload = parsePairingLink(link);
  if (!payload) return { ok: false, code: 'invalid-link' };
  if (payload.candidates.length === 0) return { ok: false, code: 'direct-address-required' };

  const body = JSON.stringify({
    pairingId: payload.pairingId,
    secret: payload.secret,
    clientLabel: payload.label ?? 'OpenChamber Feed',
    clientKind: 'desktop',
    deviceName: 'OpenChamber Feed',
    devicePlatform: process.platform,
    deviceModel: '',
    appVersion,
    dedupeKey: `feed-desktop:${installId}`,
  });

  let sawResponse = false;
  for (const candidate of payload.candidates) {
    const decision = gate.allow(candidate.url);
    if (!decision.allowed) continue;
    try {
      const response = await fetchImpl(`${candidate.url}/api/client-auth/pairing/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
      });
      sawResponse = true;
      if (!response.ok) continue;
      const result = JSON.parse(await response.text());
      const token = String(result?.clientToken ?? '');
      if (!TOKEN_PATTERN.test(token)) continue;

      const label = String(result?.server?.label ?? payload.label ?? candidate.url).trim().slice(0, 80) || candidate.url;
      const responseFingerprint = String(result?.server?.fingerprint ?? '').trim().slice(0, 40);
      return {
        ok: true,
        token,
        server: {
          id: crypto.randomUUID(),
          label,
          url: candidate.url,
          fingerprint: responseFingerprint || payload.fingerprint || null,
          connectedAt: Date.now(),
        },
      };
    } catch {
      // Try the next direct address. A malformed response is not a valid token.
    }
  }

  if (sawResponse) return { ok: false, code: 'pairing-failed' };
  const enterprise = gate.snapshot();
  if (enterprise.enterpriseMode === true) return { ok: false, code: 'enterprise-mode' };
  return { ok: false, code: 'network-failed' };
};
