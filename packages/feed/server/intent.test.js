import { describe, expect, it } from 'vitest';

import { buildIntentPrompt, buildIntentSystemPrompt, parseIntent } from './intent.js';

const card = { kind: 'goal', title: 'Ship the feed', body: 'Build the vertical feed', issues: [] };

describe('intent reading', () => {
  it('reads a plain answer', () => {
    const intent = parseIntent(JSON.stringify({ action: 'answer', depth: 1, reading: 'what changed', confidence: 0.9 }));
    expect(intent).toMatchObject({ action: 'answer', depth: 1, reading: 'what changed' });
  });

  it('clamps the depth to the two the feed can read', () => {
    expect(parseIntent(JSON.stringify({ action: 'answer', depth: 9, reading: '', confidence: 1 })).depth).toBe(2);
    expect(parseIntent(JSON.stringify({ action: 'answer', depth: -1, reading: '', confidence: 1 })).depth).toBe(0);
    expect(parseIntent(JSON.stringify({ action: 'answer', depth: 1.7, reading: '', confidence: 1 })).depth).toBe(1);
  });

  it('refuses an action it does not know, and an answer reachable from nothing', () => {
    expect(parseIntent(JSON.stringify({ action: 'delete', depth: 0, reading: '', confidence: 1 }))).toBeNull();
    expect(parseIntent('not json')).toBeNull();
    expect(parseIntent(JSON.stringify({ action: 'answer' }))).toMatchObject({ action: 'answer', depth: 0 });
  });

  it('routes an unsure ask to the answer path', () => {
    const unsure = parseIntent(JSON.stringify({ action: 'ask', depth: 0, reading: '', confidence: 0.2 }));
    expect(unsure.action).toBe('answer');
    const sure = parseIntent(JSON.stringify({ action: 'ask', depth: 2, reading: '', confidence: 0.95 }));
    expect(sure.action).toBe('ask');
    // An ask never keeps a depth: it runs in the session, not the feed.
    expect(sure.depth).toBe(0);
  });

  it('carries the card and the comment into the prompt', () => {
    const prompt = buildIntentPrompt({ comment: 'Is this done?', card });
    expect(prompt).toContain('Ship the feed');
    expect(prompt).toContain('Build the vertical feed');
    expect(prompt).toContain('Is this done?');
    expect(buildIntentSystemPrompt()).toContain('"action"');
  });

  it('flips the default toward action on a card that records a direction', () => {
    const base = buildIntentSystemPrompt();
    const record = buildIntentSystemPrompt({ cardKind: 'record' });
    // The work card keeps its safe default: an unclear comment is answered.
    expect(base).toContain('could be either, choose "answer"');
    expect(base).not.toContain('prefer "ask"');
    // A record proposes a direction: a reaction to it — agreeing, criticizing,
    // telling it to go — means the work should start.
    expect(record).toContain('records a direction or a proposal');
    expect(record).toContain('criticizing it, telling it to go');
    expect(record).toContain('prefer "ask"');
    expect(record).not.toContain('could be either, choose "answer"');
  });
});
