import { describe, expect, it } from 'vitest';

import {
  AUTHORED_RESPONSE_SCHEMA,
  buildAnswerPrompt,
  buildAnswerSystemPrompt,
  buildAuthoredCardPrompt,
  buildAuthoredCardSystemPrompt,
  buildDelegatorGateSystemPrompt,
  buildDelegatorPrompt,
  buildDelegatorSystemPrompt,
  buildIdeasPrompt,
  buildIdeasSystemPrompt,
  buildUpdateSystemPrompt,
  validateSessionLinks,
} from './prompt.js';

describe('update prompt', () => {
  it('asks for a caption that describes the work with no speaker', () => {
    const prompt = buildUpdateSystemPrompt();
    expect(prompt).toContain('not as anyone');
    expect(prompt).toContain('no "I"');
    expect(prompt).toContain('under 20 words');
    expect(prompt).toContain('Lead with the reason to open the card');
    expect(prompt).toContain('The feed CSS now rebuilds for the moved ul');
    expect(prompt).toContain('A question the work leaves open stays a question');
    expect(prompt).toContain('Never invent progress or turn a guess into a result');
    expect(prompt).toContain('refusal cases');
    expect(prompt).toContain('Your leaderboard loads on phones now');
    expect(prompt).not.toContain('status update');
  });
});

describe('validateSessionLinks', () => {
  it('keeps links to sessions the caller offered', () => {
    const kept = validateSessionLinks('The [auth session](openchamber://session/ses_a) covers it.', ['ses_a']);
    expect(kept).toBe('The [auth session](openchamber://session/ses_a) covers it.');
  });

  it('strips a link to a session it was never given, leaving the label', () => {
    const stripped = validateSessionLinks('The [mystery session](openchamber://session/ses_zzz) covers it.', ['ses_a']);
    expect(stripped).toBe('The mystery session covers it.');
    // A bare deep link the renderer would linkify goes too.
    expect(validateSessionLinks('See openchamber://session/ses_zzz now.', ['ses_a']))
      .toBe('See  now.');
  });

  it('keeps plain text untouched', () => {
    expect(validateSessionLinks('No links here.', ['ses_a'])).toBe('No links here.');
  });
});

describe('ideas prompt', () => {
  it('grounds each idea in its source project', () => {
    const system = buildIdeasSystemPrompt();
    expect(system).toContain('several projects');
    expect(system).toContain('the source\'s project line');
    // The failure the first live ideas showed: outcome level, not a plan of
    // technical steps, and never a status observation.
    expect(system).toContain('too fine-grained for an idea');
    expect(system).toContain('never a status observation');
    const prompt = buildIdeasPrompt({
      sources: [
        {
          sessionId: 'ses_a',
          title: 'Ship the feed',
          projectLabel: 'openchamber',
          objective: '',
          update: '',
          issues: [],
        },
      ],
    });
    expect(prompt).toContain('ses_a');
    expect(prompt).toContain('project: openchamber');
  });
});

describe('answer prompt', () => {
  it('carries the card\'s project and asks the reply to name it when it matters', () => {
    const system = buildAnswerSystemPrompt();
    expect(system).toContain('name the project');
    expect(system).toContain('no "I"');
    const prompt = buildAnswerPrompt({
      comment: 'Where is the header?',
      reading: '',
      card: { kind: 'goal', title: 'Ship the feed', projectLabel: 'openchamber', update: '', body: '', issues: [] },
      threads: [],
    });
    expect(prompt).toContain('project: openchamber');
  });

  it('makes a reply to a record card engage with the push instead of restating status', () => {
    const prompt = buildAnswerPrompt({
      comment: 'This idea is far too in the weeds technically',
      reading: '',
      card: { kind: 'record', title: 'Start the deployment plan', projectLabel: 'openchamber', update: '', body: '', issues: [] },
      threads: [],
    });
    expect(prompt).toContain('proposes or records a direction');
    expect(prompt).toContain('take criticism and reframe');
    expect(prompt).toContain('a status report is not a reply');
  });
});

describe('authored card prompt', () => {
  it('makes the note the whole brief and asks for its language', () => {
    const system = buildAuthoredCardSystemPrompt();
    expect(system).toContain('The note is the whole brief');
    expect(system).toContain('a hook a reader would stop to open, not a topic label');
    expect(system).toContain('Keep it a question in the body too');
    expect(system).toContain('Never turn a guess into a result');
    expect(system).toContain('the language of the note');
    expect(system).toContain('Never invent a file, result, person, number, or decision');
    expect(system).toContain('Set startSession true only when the note asks for work');
    expect(system).toContain('When unsure, set it false');
    expect(system).toContain('"startSession": true or false');
    expect(AUTHORED_RESPONSE_SCHEMA.required).toEqual(['title', 'body', 'startSession']);
    expect(AUTHORED_RESPONSE_SCHEMA.properties.startSession).toMatchObject({ type: 'boolean' });
    const prompt = buildAuthoredCardPrompt({ context: 'Ship the composer by Friday' });
    expect(prompt).toContain('Ship the composer by Friday');
    // Nothing else reaches the model: no session, project, or feed material.
    expect(prompt).not.toContain('session:');
    expect(prompt).not.toContain('project:');
  });
});

describe('delegator prompts', () => {
  it('asks the synthesis for a hook, and names the shapes it must not produce', () => {
    const system = buildDelegatorSystemPrompt();
    expect(system).toContain('The reader was not in this conversation');
    expect(system).toContain('The title is a hook a reader would stop to open, not a topic label');
    expect(system).toContain('Open with the reason to care');
    expect(system).toContain('Keep it a question in the body too');
    expect(system).toContain('Never turn a guess into a result');
    // The two failures the first live card showed, named so they repeat less.
    expect(system).toContain('a bare noun phrase');
    expect(system).toContain('the runtime now checks X');
    expect(system).toContain('Retry Handling Improvements');
  });

  it('carries the gate\'s angle to the synthesis only when the gate gave one', () => {
    const withAngle = buildDelegatorPrompt({
      sessionTitle: 'Ship the feed',
      projectLabel: 'openchamber',
      objective: '',
      exchanges: [{ request: 'q', reply: 'a' }],
      cards: [],
      gateReason: 'a decision the reader would want to find again',
    });
    expect(withAngle).toContain('The angle a reader would care about');
    expect(withAngle).toContain('a decision the reader would want to find again');

    const withoutAngle = buildDelegatorPrompt({
      sessionTitle: 'Ship the feed',
      projectLabel: 'openchamber',
      objective: '',
      exchanges: [{ request: 'q', reply: 'a' }],
      cards: [],
    });
    expect(withoutAngle).not.toContain('The angle a reader would care about');
  });

  it('tells the gate to name the angle in the reader\'s terms', () => {
    const system = buildDelegatorGateSystemPrompt();
    expect(system).toContain('the angle a reader would care about');
    expect(system).toContain('Not a label');
  });
});
