import { describe, expect, it } from 'bun:test';

import { createConnectionGate } from './connection-policy.mjs';
import { createFeedMediaReader, createFeedRequester } from './feed-request.mjs';

const token = 'oc_client_1234567890abcdefghijklmnopqrstuvwxyz';
const server = { id: 'server-1', label: 'Workstation', url: 'http://127.0.0.1:3210', fingerprint: null, connectedAt: 1 };
const gate = createConnectionGate({
  readPolicy: () => ({ enterpriseMode: false, organization: null, policyError: null, allowedFeedServers: [] }),
});
const getActive = () => ({ server, token });

describe('feed requests', () => {
  it('forwards only feed paths with the token, and never leaks it in an error', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response('{"cards":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const { request } = createFeedRequester({ getActive, gate, fetchImpl });
    const result = await request('/api/feed/cards?cursor=2', 'GET', '');
    expect(result.status).toBe(200);
    expect(result.body).toBe('{"cards":[]}');
    expect(calls[0].url).toBe('http://127.0.0.1:3210/api/feed/cards?cursor=2');
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(calls[0].init.body).toBeUndefined();

    const rejected = await request('/api/system/shutdown', 'POST', '{}');
    expect(rejected.status).toBe(400);
    expect(rejected.body).not.toContain(token);
    expect(calls.length).toBe(1);
  });

  it('sends a body only for posts', async () => {
    const calls = [];
    const { request } = createFeedRequester({
      getActive,
      gate,
      fetchImpl: async (url, init) => { calls.push(init); return new Response('{}', { status: 200 }); },
    });
    await request('/api/feed/cards', 'POST', '{"context":"note"}');
    expect(calls[0].body).toBe('{"context":"note"}');
    expect(calls[0].headers['Content-Type']).toBe('application/json');
  });

  it('checks the policy on every request', async () => {
    let policy = { enterpriseMode: false, organization: null, policyError: null, allowedFeedServers: [] };
    const restrictedGate = createConnectionGate({ readPolicy: () => policy });
    const { request } = createFeedRequester({
      getActive,
      gate: restrictedGate,
      fetchImpl: async () => new Response('{"cards":[]}', { status: 200 }),
    });
    expect((await request('/api/feed/cards')).status).toBe(200);
    policy = { enterpriseMode: true, organization: null, policyError: null, allowedFeedServers: [] };
    expect((await request('/api/feed/cards')).status).toBe(403);
  });

  it('streams media bytes with their content type', async () => {
    const readMedia = createFeedMediaReader({
      getActive,
      gate,
      fetchImpl: async (url, init) => {
        expect(url).toBe('http://127.0.0.1:3210/api/feed/cards/card_1/media/file');
        expect(init.headers.Authorization).toBe(`Bearer ${token}`);
        return new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } });
      },
    });
    const result = await readMedia('card_1');
    expect(result.headers.contentType).toBe('image/png');
    expect(Array.from(new Uint8Array(await new Response(result.body).arrayBuffer()))).toEqual([1, 2, 3]);
    expect(await readMedia('../cards')).toBeNull();
  });

  it('forwards Range for a recording and keeps a partial response', async () => {
    const readMedia = createFeedMediaReader({
      getActive,
      gate,
      fetchImpl: async (url, init) => {
        expect(url).toBe('http://127.0.0.1:3210/api/feed/cards/card_1/media/video');
        expect(init.headers.Range).toBe('bytes=10-19');
        expect(init.headers.Authorization).toBe(`Bearer ${token}`);
        return new Response(Buffer.from([4, 5]), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 10-11/20',
            'Accept-Ranges': 'bytes',
          },
        });
      },
    });
    const result = await readMedia('card_1', { kind: 'video', range: 'bytes=10-19' });
    expect(result.status).toBe(206);
    expect(result.headers.contentRange).toBe('bytes 10-11/20');
    expect(result.headers.acceptRanges).toBe('bytes');
    expect(Array.from(new Uint8Array(await new Response(result.body).arrayBuffer()))).toEqual([4, 5]);
  });
});
