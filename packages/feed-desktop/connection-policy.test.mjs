import { describe, expect, it } from 'bun:test';

import { createConnectionGate, normalizeServerOrigin } from './connection-policy.mjs';

const gateWith = (policy) => createConnectionGate({ readPolicy: () => policy });
const off = { enterpriseMode: false, organization: null, policyError: null, allowedFeedServers: [] };
const on = (allowedFeedServers, policyError = null) => ({
  enterpriseMode: true,
  organization: 'Acme',
  policyError,
  allowedFeedServers,
});

describe('feed connection policy', () => {
  it('normalizes a server to its origin', () => {
    expect(normalizeServerOrigin('  http://127.0.0.1:3210/feed.html?x=1#y  ')).toBe('http://127.0.0.1:3210');
    expect(normalizeServerOrigin('https://oc.example.test/')).toBe('https://oc.example.test');
    expect(normalizeServerOrigin('openchamber://connect')).toBeNull();
    expect(normalizeServerOrigin('http://user:pass@oc.example.test')).toBeNull();
  });

  it('allows any server outside enterprise mode', () => {
    expect(gateWith(off).allow('https://oc.example.test/feed.html').allowed).toBe(true);
    expect(gateWith(off).allow('not-a-url').allowed).toBe(false);
  });

  it('refuses every server in enterprise mode without a file pin', () => {
    const gate = gateWith(on([]));
    expect(gate.allow('https://oc.example.test').allowed).toBe(false);
    expect(gate.snapshot().enterpriseMode).toBe(true);
    expect(gate.snapshot().organization).toBe('Acme');
  });

  it('allows only pinned origins, then applies a policy change immediately', () => {
    let policy = on([' https://oc.example.test/old ']);
    const gate = createConnectionGate({ readPolicy: () => policy });
    expect(gate.allow('https://oc.example.test:443/cards').allowed).toBe(true);
    expect(gate.allow('https://other.example.test').allowed).toBe(false);
    policy = on(['https://other.example.test']);
    expect(gate.allow('https://oc.example.test').allowed).toBe(false);
    expect(gate.allow('https://other.example.test').allowed).toBe(true);
  });

  it('fails closed on an invalid pin and on an unreadable policy', () => {
    expect(gateWith(on([''])).allow('https://oc.example.test').allowed).toBe(false);
    expect(gateWith(on([], 'permission denied')).allow('https://oc.example.test').allowed).toBe(false);
  });
});
