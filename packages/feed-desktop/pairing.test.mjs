import { describe, expect, it } from 'bun:test';

import { createConnectionGate } from './connection-policy.mjs';
import { parsePairingLink, redeemPairing } from './pairing.mjs';

const encodePayload = (payload) => Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
const linkFor = (candidates, overrides = {}) => {
  const payload = {
    v: 2,
    pairingId: 'pair_123456789012',
    secret: 'secret_12345678901234567890',
    candidates,
    ...overrides,
  };
  return `openchamber://connect?v=2&p=${encodePayload(payload)}`;
};
const gate = createConnectionGate({
  readPolicy: () => ({ enterpriseMode: false, organization: null, policyError: null, allowedFeedServers: [] }),
});

describe('pairing links', () => {
  it('parses direct candidates and ignores relay candidates', () => {
    const parsed = parsePairingLink(linkFor([
      { type: 'lan', url: 'http://127.0.0.1:3000/feed', priority: 1 },
      { type: 'relay', relayUrl: 'wss://relay.test/ws', serverId: 'srv_1' },
      { type: 'tunnel', url: 'https://oc.example.test/', priority: 10 },
    ]));
    expect(parsed?.pairingId).toBe('pair_123456789012');
    expect(parsed?.candidates.map((candidate) => candidate.url)).toEqual([
      'https://oc.example.test',
      'http://127.0.0.1:3000',
    ]);
  });

  it('rejects malformed and expired links', () => {
    expect(parsePairingLink('https://example.test')).toBeNull();
    expect(parsePairingLink('openchamber://connect?v=1&p=abc')).toBeNull();
    expect(parsePairingLink(linkFor([], { expiresAt: '2020-01-01T00:00:00Z' }))).toBeNull();
  });

  it('redeems once against the highest-priority reachable server', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        clientToken: 'oc_client_1234567890abcdefghijklmnopqrstuvwxyz',
        server: { label: 'Workstation', fingerprint: 'AAAA-BBBB' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const result = await redeemPairing({
      link: linkFor([
        { type: 'lan', url: 'http://127.0.0.1:3000', priority: 1 },
        { type: 'tunnel', url: 'https://oc.example.test', priority: 10 },
      ]),
      installId: 'install-1',
      gate,
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.server.url).toBe('https://oc.example.test');
    expect(result.server.fingerprint).toBe('AAAA-BBBB');
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe('https://oc.example.test/api/client-auth/pairing/redeem');
    const sent = JSON.parse(calls[0].init.body);
    expect(sent.pairingId).toBe('pair_123456789012');
    expect(sent.clientKind).toBe('desktop');
    expect(sent.dedupeKey).toBe('feed-desktop:install-1');
  });

  it('reports a distinct code when the link has no direct address', async () => {
    const result = await redeemPairing({
      link: linkFor([{ type: 'relay', relayUrl: 'wss://relay.test/ws', serverId: 'srv_1' }]),
      installId: 'install-1',
      gate,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    expect(result).toEqual({ ok: false, code: 'direct-address-required' });
  });

  it('reports an enterprise refusal before any network call', async () => {
    let called = false;
    const result = await redeemPairing({
      link: linkFor([{ type: 'lan', url: 'http://127.0.0.1:3000', priority: 1 }]),
      installId: 'install-1',
      gate: createConnectionGate({
        readPolicy: () => ({ enterpriseMode: true, organization: null, policyError: null, allowedFeedServers: [] }),
      }),
      fetchImpl: async () => { called = true; return new Response('{}', { status: 200 }); },
    });
    expect(result).toEqual({ ok: false, code: 'enterprise-mode' });
    expect(called).toBe(false);
  });

  it('reports a rejected pairing without exposing the secret', async () => {
    const result = await redeemPairing({
      link: linkFor([{ type: 'lan', url: 'http://127.0.0.1:3000', priority: 1 }]),
      installId: 'install-1',
      gate,
      fetchImpl: async () => new Response('{"error":"Invalid or expired pairing session"}', { status: 401 }),
    });
    expect(result).toEqual({ ok: false, code: 'pairing-failed' });
  });
});
