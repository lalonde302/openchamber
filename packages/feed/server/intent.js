// What a comment is asking for. One comment is read once, and the reading
// decides where it goes: `ask` keeps the only path that can touch the user's
// projects (the card's own session); `answer` reads the feed's own material and
// replies with a card. Neither choice is left to the surface. Everything here
// is pure except the prompt text, so the classification and its clamp are
// testable without a server.

import { asNonEmptyString, isPlainObject } from './guards.js';

/** The two ways a comment can be served. */
const INTENT_ACTIONS = new Set(['ask', 'answer']);

/**
 * How far an answer may read. 0 is the card and its thread; 1 also reads the
 * related sessions' heads; 2 also reads their recent work. The reader picks a
 * depth, the server clamps it.
 */
const ANSWER_DEPTH_MAX = 2;

export const INTENT_TEXT_CHAR_LIMIT = 4000;
export const INTENT_READING_CHAR_LIMIT = 240;

/**
 * The proportion of comments that become `ask`. The classifier returns a
 * confidence; the server only routes to the session path when it is at least
 * this certain. A wrong `ask` runs in the user's project and can edit files, so
 * the threshold is deliberately high: an unclear comment is answered, never
 * run.
 */
const INTENT_ASK_CONFIDENCE = 0.7;

export const INTENT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['ask', 'answer'],
      description: 'ask runs in the card\'s session; answer replies with a card and touches nothing',
    },
    depth: {
      type: 'integer',
      minimum: 0,
      maximum: ANSWER_DEPTH_MAX,
      description: 'How far an answer reads: 0 card only, 1 related sessions, 2 their recent work',
    },
    reading: {
      type: 'string',
      description: 'One short sentence saying what the comment is about',
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'How sure you are of the action',
    },
  },
  required: ['action', 'depth', 'reading', 'confidence'],
  additionalProperties: false,
};

export const buildIntentSystemPrompt = ({ cardKind = '' } = {}) => {
  const lines = [
    'You read one comment left on a card in a feed of the reader\'s own work and decide how to serve it.',
    `Return JSON only, exactly in this shape: {"action": "answer", "depth": 0, "reading": "...", "confidence": 0.9}.`,
    'action is "ask" only when the comment asks to change something, do work, or open the session — it will run in the session behind the card with its agent and can edit files.',
    'action is "answer" for every other comment: a question about the work, an observation, a request to explain or compare or summarise. It replies from the feed\'s own material and touches nothing.',
  ];
  if (cardKind === 'record') {
    // A record proposes or holds a direction. A reaction to it — agreement,
    // criticism, a push to get on with it — is the reader directing the work,
    // and directing the work is what the ask path is for.
    lines.push(
      'This card records a direction or a proposal. A comment that reacts to it — agreeing, criticizing it, telling it to go, asking why it has not happened — is "ask": the work should start in the session behind the card, which can act on the direction.',
      'On this card, when the comment could be either, prefer "ask". Only a plain question about the idea itself — what it means, why it matters, what it costs — is "answer".',
    );
  } else {
    lines.push('When the comment could be either, choose "answer". Never choose "ask" unless the comment plainly asks for work to be done.');
  }
  lines.push(
    'depth says how much of the feed\'s material an "answer" needs: 0 the card alone; 1 the related sessions too; 2 also what those sessions most recently did. Only raise it when the comment needs it.',
    'reading is one short sentence saying what the comment is about, in the language of the comment.',
    'confidence is how sure you are of action, a number from 0 to 1.',
    'Answer in the language of the comment.',
  );
  return lines.join(' ');
};

export const buildIntentPrompt = ({ comment, card }) => {
  const lines = ['Card:', ''];
  lines.push(`  kind: ${card.kind}`);
  lines.push(`  title: ${card.title || '(untitled card)'}`);
  if (card.body) lines.push(`  body: ${card.body}`);
  for (const issue of card.issues ?? []) {
    lines.push(`  issue: ${issue.identifier || issue.id || '(no key)'} ${issue.title || ''}`.trimEnd());
  }
  lines.push('', 'Comment:', '', comment, '', 'Read the comment now.');
  return lines.join('\n');
};

/**
 * The reader's answer, clamped and made safe. An unreadable answer is never
 * guessed at: `null` sends the caller to the answer path, which cannot touch
 * the user's projects.
 */
export const parseIntent = (rawText) => {
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawText ?? ''));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const rawAction = asNonEmptyString(parsed.action);
  if (!rawAction || !INTENT_ACTIONS.has(rawAction)) return null;
  const rawDepth = Number(parsed.depth);
  const depth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(ANSWER_DEPTH_MAX, Math.trunc(rawDepth))) : 0;
  const rawConfidence = Number(parsed.confidence);
  const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 1;
  const reading = asNonEmptyString(parsed.reading) ?? '';
  // A run in the user's project is only chosen when the reader is sure.
  const action = rawAction === 'ask' && confidence >= INTENT_ASK_CONFIDENCE ? 'ask' : 'answer';
  return {
    action,
    depth: action === 'answer' ? depth : 0,
    reading,
    confidence,
  };
};
