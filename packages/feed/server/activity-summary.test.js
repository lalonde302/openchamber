import { describe, expect, it } from 'vitest';

import { summarizeModelCallGroup } from './activity-summary.js';

describe('feed activity summaries', () => {
  it('combines successful calls in processing order', () => {
    expect(summarizeModelCallGroup([
      { kind: 'intent', status: 'ok' },
      { kind: 'answer', status: 'ok' },
    ])).toBe('feed.activity.summary.commentAnswered');
  });

  it('describes a failed step without claiming it succeeded', () => {
    expect(summarizeModelCallGroup([
      { kind: 'delegation-gate', status: 'ok' },
      { kind: 'delegation-synthesis', status: 'error' },
    ])).toBe('feed.activity.summary.delegationWriteFailed');
  });

  it('stores a summary key for a failed single call', () => {
    expect(summarizeModelCallGroup([
      { kind: 'update', status: 'error', errorCode: 'aborted' },
    ])).toBe('feed.activity.summary.update.failure');
  });
});
