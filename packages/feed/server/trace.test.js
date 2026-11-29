import { describe, expect, it, vi } from 'vitest';

import { recordModelCall } from './trace.js';

const fakeStore = () => {
  const calls = [];
  return {
    calls,
    store: {
      appendModelCall: (call) => { calls.push(call); },
    },
  };
};

describe('feed model-call trace', () => {
  it('keeps the prompt, the reply, and the model of a successful call', async () => {
    const { calls, store } = fakeStore();
    let clock = 1_000;
    const result = await recordModelCall({
      store,
      kind: 'answer',
      groupId: 'cmt-1',
      cardId: 'ses_one',
      sessionId: 'ses_one',
      commentId: 'cmt-1',
      label: 'Ship the feed',
      now: () => clock,
    }, async (onRequest) => {
      onRequest('the whole prompt');
      clock += 25;
      return { text: 'the raw reply', providerID: 'p', modelID: 'm', source: 'default' };
    });

    expect(result.text).toBe('the raw reply');
    expect(calls).toEqual([expect.objectContaining({
      groupId: 'cmt-1',
      kind: 'answer',
      status: 'ok',
      durationMs: 25,
      requestText: 'the whole prompt',
      responseText: 'the raw reply',
      providerID: 'p',
      modelID: 'm',
    })]);
  });

  it('records the prompt of a call that failed, then rethrows', async () => {
    const { calls, store } = fakeStore();
    const failure = Object.assign(new Error('no small model'), { code: 'small-model-unavailable' });

    await expect(recordModelCall({
      store,
      kind: 'intent',
      groupId: 'cmt-2',
      now: () => 1_000,
    }, async (onRequest) => {
      onRequest('the prompt that failed');
      throw failure;
    })).rejects.toBe(failure);

    expect(calls).toEqual([expect.objectContaining({
      status: 'error',
      errorCode: 'small-model-unavailable',
      errorMessage: 'no small model',
      requestText: 'the prompt that failed',
    })]);
  });

  it('marks an aborted call as stopped', async () => {
    const { calls, store } = fakeStore();
    const failure = Object.assign(new Error('aborted'), { name: 'AbortError' });

    await expect(recordModelCall({
      store,
      kind: 'delegation-gate',
      groupId: 'delegation-ses_one-1',
      now: () => 1_000,
    }, async () => { throw failure; })).rejects.toBe(failure);

    expect(calls[0]).toMatchObject({ status: 'error', errorCode: 'aborted' });
  });

  it('never lets a trace write failure cost the reply', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await recordModelCall({
        store: { appendModelCall: () => { throw new Error('disk full'); } },
        kind: 'update',
        groupId: 'update-ses_one-1',
        now: () => 1_000,
      }, async (onRequest) => {
        onRequest('prompt');
        return { text: 'reply' };
      });

      expect(result.text).toBe('reply');
      expect(warned).toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });

  it('runs without a store or a known kind', async () => {
    let seen = '';
    const result = await recordModelCall({
      store: null,
      kind: 'intent',
      groupId: 'g',
      now: () => 1_000,
    }, async (onRequest) => {
      onRequest('prompt');
      seen = 'ran';
      return { text: 'reply' };
    });

    expect(seen).toBe('ran');
    expect(result.text).toBe('reply');
  });
});
