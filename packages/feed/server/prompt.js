// Prompts and bounds for the feed surface. Both calls are small and bounded:
// the update is one short status paragraph built from the work unit and the
// newest exchange, the threads call picks ids out of a candidate list the
// server already assembled. Neither call leaves the small-model chain the
// user configured for OpenChamber.

export const UPDATE_TEXT_CHAR_LIMIT = 400;
export const UPDATE_CONTEXT_CHAR_LIMIT = 1_500;
export const UPDATE_MAX_OUTPUT_TOKENS = 160;
export const OBJECTIVE_EXCERPT_CHAR_LIMIT = 240;
const SUBJECT_OBJECTIVE_CHAR_LIMIT = 600;
export const CANDIDATE_TITLE_CHAR_LIMIT = 120;
export const THREAD_CANDIDATE_LIMIT = 150;
export const THREAD_LIMIT = 6;
export const THREAD_MAX_OUTPUT_TOKENS = 200;

/** One suggestion is a title and two sentences, grounded in one source. */
export const IDEA_TITLE_CHAR_LIMIT = 90;
export const IDEA_BODY_CHAR_LIMIT = 240;
export const IDEA_SOURCE_LIMIT = 6;
export const IDEA_LIMIT = 3;
export const IDEA_MAX_OUTPUT_TOKENS = 400;
export const IDEA_ISSUE_LIMIT = 3;

export const IDEAS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    ideas: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short, concrete title' },
          body: { type: 'string', description: 'One or two sentences saying what to do or decide' },
          sourceSessionId: { type: 'string', description: 'A session id from the list' },
          issueId: { type: 'string', description: 'An issue id from that session, or an empty string' },
        },
        required: ['title', 'body', 'sourceSessionId', 'issueId'],
        additionalProperties: false,
      },
    },
  },
  required: ['ideas'],
  additionalProperties: false,
};

export const buildIdeasSystemPrompt = () => [
  'You suggest what the user could do next, using their own work sessions and the issues linked to them.',
  `Return up to ${IDEA_LIMIT} ideas, JSON only, exactly in this shape: {"ideas": [{"title": "...", "body": "...", "sourceSessionId": "...", "issueId": "..."}]}`,
  'A title is short and concrete. A body is one or two sentences: a decision the work still needs, or a next step the work implies.',
  'Stay at the level of what to accomplish or decide, in the reader\'s terms. A plan of steps, a list of technical checks, or a breakdown into subtasks is too fine-grained for an idea: fold it into the outcome or skip the idea.',
  'An idea is a proposal to act on, never a status observation. A body that only says where the work stands is not an idea.',
  'The feed shows work from several projects, so make each idea say which project it belongs to whenever the idea alone would not; take the name from the source\'s project line.',
  'Use only the material below. Never invent a project, file, issue, or result. Do not restate a session update.',
  'Every idea must name one sourceSessionId from the list. Set issueId to an issue id from that session when the idea depends on it, otherwise an empty string.',
  'Answer in English.',
  'Return {"ideas": []} when nothing is worth suggesting.',
].join(' ');

export const buildIdeasPrompt = ({ sources }) => {
  const lines = ['Sessions:', ''];
  for (const source of sources) {
    lines.push(`- ${source.sessionId}`);
    lines.push(`  title: ${clip(source.title, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'}`);
    lines.push(`  project: ${source.projectLabel || '(unknown)'}`);
    lines.push(`  work unit: ${clip(source.objective, SUBJECT_OBJECTIVE_CHAR_LIMIT) || '(no goal)'}`);
    lines.push(`  update: ${clip(source.update, UPDATE_TEXT_CHAR_LIMIT) || '(none)'}`);
    if (source.issues.length > 0) {
      for (const issue of source.issues) {
        lines.push(`  issue ${issue.id} | ${issue.identifier || '(no key)'} | ${clip(issue.title, CANDIDATE_TITLE_CHAR_LIMIT)}`);
      }
    }
    lines.push('');
  }
  lines.push('Return the ideas now.');
  return lines.join('\n');
};

/** A card's reply answers the comment above it; the card carries one picture. */
export const ANSWER_TEXT_CHAR_LIMIT = 400;
export const ANSWER_COMMENT_CHAR_LIMIT = 300;
export const ANSWER_MAX_OUTPUT_TOKENS = 260;
/** One answer may read this many related sessions, however deep it goes. */
export const ANSWER_SESSION_LIMIT = 6;
/** How much of one related session's head or work the answer may read. */
export const ANSWER_HEAD_CHAR_LIMIT = 320;
const ANSWER_WORK_CHAR_LIMIT = 900;

export const ANSWER_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'The reply, in the reader\'s own words' },
  },
  required: ['text'],
  additionalProperties: false,
};

export const buildAnswerSystemPrompt = () => [
  'You answer one comment left on a card in a feed of the reader\'s own work.',
  'Write the reply the reader would want: the outcome first, plain and easy words.',
  'One or two sentences, at most 30 words. No headings, bullets, emoji, or colon-then-list.',
  'When the reply points at a session, link it in markdown with the id given below: [its title](openchamber://session/<id>). Never invent an id.',
  'Speak about the work, not as anyone: no "I", no "we".',
  'Say what the material below actually shows. Never invent progress, files, numbers, or a decision that is not there.',
  'If the material does not answer the comment, say plainly what the feed can see and what it cannot.',
  'The feed spans several projects. When the reply needs it to be clear which work it is about, name the project, taking the name from the project line below.',
  'You are replying as a card in the feed, not as the agent that did the work.',
  'Answer in the language of the comment.',
].join(' ');

export const buildAnswerPrompt = ({ comment, reading, card, threads }) => {
  const lines = ['Card:', ''];
  lines.push(`  kind: ${card.kind}`);
  lines.push(`  title: ${card.title || '(untitled card)'}`);
  if (card.projectLabel) lines.push(`  project: ${card.projectLabel}`);
  if (card.sessionId) lines.push(`  session: openchamber://session/${card.sessionId}`);
  if (card.update) lines.push(`  update: ${clip(card.update, UPDATE_TEXT_CHAR_LIMIT)}`);
  if (card.body) lines.push(`  body: ${card.body}`);
  if (card.preview?.url) {
    lines.push(`  previewUrl: ${card.preview.url}`);
    if (card.preview.provider) lines.push(`  previewProvider: ${card.preview.provider}`);
    if (card.preview.branch) lines.push(`  previewBranch: ${card.preview.branch}`);
    if (card.preview.prNumber) lines.push(`  previewPR: #${card.preview.prNumber}`);
    if (card.preview.commitSha) lines.push(`  previewCommit: ${card.preview.commitSha.slice(0, 12)}`);
  }
  for (const issue of card.issues ?? []) {
    lines.push(`  issue ${issue.identifier || issue.id || '(no key)'} | ${issue.title || ''}`.trimEnd());
  }
  if (card.kind === 'record') {
    // A record proposes or holds a direction. A comment here is a push on that
    // direction, and a status restatement would say nothing the reader did not
    // already know.
    lines.push(
      '  This card proposes or records a direction, and the comment below is a push on it.',
      '  Respond to what the reader said: take criticism and reframe the idea in their terms, or pose the one or two questions that decide how to proceed.',
      '  Never restate where the work stands; a status report is not a reply.',
    );
  }
  lines.push('', 'The comment:', '', clip(comment, ANSWER_COMMENT_CHAR_LIMIT), '');
  if (reading) lines.push(`What the comment is about: ${reading}`, '');
  if (threads.length > 0) {
    lines.push('Related sessions in the reader\'s own work:', '');
    for (const thread of threads) {
      lines.push(`- ${clip(thread.title, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'}${thread.projectLabel ? ` | ${thread.projectLabel}` : ''}`);
      lines.push(`  session: openchamber://session/${thread.sessionId}`);
      if (thread.head) lines.push(`  request: ${clip(thread.head, ANSWER_HEAD_CHAR_LIMIT)}`);
      if (thread.work) lines.push(`  latest: ${clip(thread.work, ANSWER_WORK_CHAR_LIMIT)}`);
    }
    lines.push('');
  }
  lines.push('Write the reply now.');
  return lines.join('\n');
};

/** Context attached when the user spins up a new OpenChamber agent from a card chat. */
export const buildAgentLaunchPrompt = ({ instruction, card, history = '' }) => {
  const lines = [String(instruction ?? '').trim(), '', '---', 'Context from the feed card:'];
  lines.push(`- Title: ${card.title || '(untitled card)'}`);
  if (card.projectLabel) lines.push(`- Project / Repo: ${card.projectLabel}`);
  if (card.body) lines.push(`- Summary: ${card.body}`);
  if (card.update) lines.push(`- Latest update: ${clip(card.update, UPDATE_TEXT_CHAR_LIMIT)}`);
  if (card.preview?.url) {
    lines.push(`- Preview URL: ${card.preview.url}`);
    if (card.preview.provider) lines.push(`- Preview provider: ${card.preview.provider}`);
    if (card.preview.branch) lines.push(`- Preview branch: ${card.preview.branch}`);
    if (card.preview.prNumber) lines.push(`- Preview PR: #${card.preview.prNumber}`);
    if (card.preview.commitSha) lines.push(`- Preview commit: ${card.preview.commitSha}`);
  }
  if (card.sessionId) lines.push(`- Source session: ${card.sessionId}`);
  for (const issue of card.issues ?? []) {
    lines.push(`- Issue ${issue.identifier || issue.id || ''}: ${issue.title || ''}`.trimEnd());
  }
  if (history) lines.push('', 'Recent chat on this card:', history);
  return lines.join('\n');
};

/**
 * Keep only the session links the caller actually offered. A reply can mention
 * a source it was given; an id the model invented is stripped back to the
 * label (or removed when the link stood alone), so a comment can never point
 * at an arbitrary session.
 */
export const validateSessionLinks = (text, allowedIds) => {
  const allowed = allowedIds instanceof Set ? allowedIds : new Set(Array.isArray(allowedIds) ? allowedIds : []);
  const value = String(text ?? '');
  if (!value) return value;
  const withLinks = value.replace(
    /\[([^\]]*)\]\(openchamber:\/\/session\/([A-Za-z0-9_-]+)(?:\?[^)]*)?\)/g,
    (whole, label, id) => (allowed.has(id) ? whole : label),
  );
  // A bare deep link is linkified by the renderer, so it needs the same check.
  return withLinks.replace(
    /openchamber:\/\/session\/([A-Za-z0-9_-]+)(?:\?\S*)?/g,
    (whole, id) => (allowed.has(id) ? whole : ''),
  );
};

export const THREADS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Candidate session ids, most related first',
    },
  },
  required: ['ids'],
  additionalProperties: false,
};

/** Cut text to a limit without splitting a word, marking the cut with an ellipsis. */
export const clip = (text, limit) => {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `${value.slice(0, limit).trimEnd()}…`;
};

export const buildUpdateSystemPrompt = () => [
  'You write the caption on a card in a feed of the user\'s work.',
  'One sentence, under 20 words. Plain words, past or present tense, easy to read at a glance.',
  'Lead with the reason to open the card: what the reader can do again, decide, or notice. A short question is welcome when the work raises one.',
  'Say what changed or what is in progress in the reader\'s terms. Never a list of features, a file name, or the machinery behind the change.',
  'Speak about the work, not as anyone: no "I", no "we". "Your" is fine when it helps.',
  'Good: "Your leaderboard loads on phones now." Not: "I fixed the leaderboard mobile layout."',
  'Not: "The feed CSS now rebuilds for the moved ul, so snap scrolling and the action rail return." That names CSS and a moved element; say what the reader gets back instead.',
  'A question the work leaves open stays a question. Never answer it with a result the material does not show.',
  'A posted caption is never rewritten; you write the next one. Say what changed since the previous post and do not repeat it.',
  'No headings, bullets, emoji, quotes, or colon-then-list. Never use "verified", "expected", "refusal cases", "implemented", "integrated", or "Done:".',
  'Use only the work unit and the recent exchange below; if nothing happened yet, say that plainly. Never invent progress or turn a guess into a result.',
  'Answer in the language of the work unit.',
].join(' ');

export const buildUpdatePrompt = ({ title, objective, projectLabel, latestRequest, latestReply, previousPost }) => [
  'Work unit:',
  clip(objective, SUBJECT_OBJECTIVE_CHAR_LIMIT) || clip(title, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)',
  '',
  `Project: ${projectLabel || '(unknown)'}`,
  '',
  'Previous post (already posted, never repeat it):',
  clip(previousPost, UPDATE_TEXT_CHAR_LIMIT) || '(none)',
  '',
  'Latest request:',
  latestRequest || '(none yet)',
  '',
  'Latest reply:',
  latestReply || '(none yet)',
  '',
  'Write the next post now.',
].join('\n');

export const buildThreadsSystemPrompt = ({ limit }) => [
  'You pick which existing sessions relate to one work session, so its card can list them.',
  `Return JSON only, exactly in this shape: {"ids": ["session id", ...]}.`,
  `Pick at most ${limit} ids from the candidate list, most related first.`,
  'Return {"ids": []} when nothing relates.',
  'Only use ids from the candidate list; never invent one.',
].join(' ');

export const buildThreadsPrompt = ({ subject, candidates }) => {  const lines = [
    'Work session:',
    `  id: ${subject.id}`,
    `  title: ${clip(subject.title, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'}`,
    `  project: ${subject.projectLabel || '(unknown)'}`,
    `  work unit: ${clip(subject.objective, SUBJECT_OBJECTIVE_CHAR_LIMIT) || '(no goal — an active chat session)'}`,
    '',
    'Candidate sessions:',
  ];
  for (const candidate of candidates) {
    const goalMarker = candidate.kind === 'goal' ? ' | has a goal' : '';
    lines.push(`- ${candidate.sessionId} | ${clip(candidate.title, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'} | ${candidate.directoryLabel || '(unknown)'}${goalMarker}`);
  }
  lines.push('', 'Return the related session ids now.');
  return lines.join('\n');
};

/** A related session's newest user message, clipped for the answer prompt. */
export const THREAD_HEAD_CHAR_LIMIT = 320;

/** How much agent text one answer may read from a related session. */
export const THREAD_WORK_CHAR_LIMIT = 1200;

// --- the delegator ---------------------------------------------------------

/** How much of the finished exchange the gate reads. */
export const DELEGATOR_EXCHANGE_CHAR_LIMIT = 3_000;
/** How much of the gate's angle the synthesis carries forward. */
const DELEGATOR_GATE_REASON_CHAR_LIMIT = 300;
/** How many existing delegated cards the synthesis sees as siblings. */
export const DELEGATOR_SIBLING_LIMIT = 6;
export const DELEGATOR_TITLE_CHAR_LIMIT = 90;
export const DELEGATOR_BODY_CHAR_LIMIT = 600;
export const DELEGATOR_UPDATE_CHAR_LIMIT = 400;
export const DELEGATOR_GATE_MAX_OUTPUT_TOKENS = 120;
export const DELEGATOR_MAX_OUTPUT_TOKENS = 700;

export const DELEGATOR_GATE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    worth: { type: 'boolean', description: 'True when the exchange produced something a card should hold' },
    reason: { type: 'string', description: 'One short sentence saying why or why not' },
  },
  required: ['worth', 'reason'],
  additionalProperties: false,
};

export const buildDelegatorGateSystemPrompt = () => [
  'You read one finished exchange from a work session and decide whether it is worth a card in a feed of the reader\'s own work.',
  'A card holds what a person would want to find again: a decision made, a result reached, a design settled, a follow-up promised.',
  'A card is not the exchange itself: ordinary progress, back and forth, and unfinished explorations are not worth one.',
  'Most exchanges are not worth a card. Say so plainly.',
  'When the exchange is worth a card, the reason names the angle a reader would care about, in their terms: the consequence, the surprise, the decision. Not a label like "design decision".',
  'Use only the material below. Answer in English.',
  'Return JSON only, exactly in this shape: {"worth": true|false, "reason": "..."}',
].join(' ');

export const buildDelegatorGatePrompt = ({ sessionTitle, projectLabel, exchange, cardTitles }) => {
  const lines = ['The exchange:', ''];
  lines.push(`session: ${clip(sessionTitle, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'}`);
  lines.push(`project: ${projectLabel || '(unknown)'}`);
  lines.push('');
  lines.push(exchange);
  lines.push('');
  if (cardTitles.length > 0) {
    lines.push('Cards the feed already holds, so something already recorded is not worth a second card:');
    for (const title of cardTitles) lines.push(`- ${clip(title, CANDIDATE_TITLE_CHAR_LIMIT)}`);
    lines.push('');
  }
  lines.push('Decide now.');
  return lines.join('\n');
};

export const DELEGATOR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['create', 'update', 'ignore'], description: 'What to do with the exchange' },
    cardId: { type: 'string', description: 'The card id to update, for action "update"' },
    title: { type: 'string', description: 'A hook a reader would stop to open, not a topic label, for action "create"' },
    body: { type: 'string', description: 'Reason to care first: the consequence, decision, or open question, then the detail that makes it concrete, for action "create"' },
    update: { type: 'string', description: 'What the reader learns that they did not know, for action "update"' },
  },
  required: ['action'],
  additionalProperties: false,
};

export const buildDelegatorSystemPrompt = () => [
  'You decide what a finished work exchange leaves behind as a card in a feed of the reader\'s own work.',
  'The reader was not in this conversation and did not see the work happen. Write the card they would want to open.',
  'A card stands on its own: it is written so it still makes sense days later, without the session in front of you.',
  'The title is a hook a reader would stop to open, not a topic label. Lead with the surprising consequence, the question the work raises, or the choice the reader now faces. A short question is welcome. Never a bare noun phrase.',
  'The body is two or three sentences. Open with the reason to care: the consequence for the reader, the decision, or the question now in the reader\'s hands. The rest adds the one detail that makes it concrete. Never describe the machinery.',
  'A question the work raises but does not settle is a good hook. Keep it a question in the body too: say what the material shows and where it stops.',
  'Status-report phrasing is excluded: "the runtime now checks X", "X was updated to handle Y", "verified", "implemented". Name what it means for the work, never what the code does.',
  'Speak about the work, not as anyone: no "I", no "we". No headings, bullets, emoji, or colon-then-list.',
  'Use only the material below. Never invent a file, result, or decision. Never turn a guess into a result, however good the click. A hook the material does not support is a wrong hook.',
  'Return JSON only, exactly in this shape: {"action": "create"|"update"|"ignore", "cardId": "...", "title": "...", "body": "...", "update": "..."}',
  '"create" writes a new card: a title and a body. "update" adds one short note to an existing card: name its cardId and write "update" as news, what the reader learns that they did not know.',
  '"ignore" when nothing is worth keeping. Most exchanges deserve "ignore".',
  'When the exchange moves work an existing card already holds, prefer "update" over a second card.',
  'Examples:',
  'The exchange settled that a shared asset should be compiled once and reused, because the build compiled it five times.',
  'Title: "The build stopped compiling the same file five times"',
  'Body: "One shared asset replaced five compiles, and the slowest step dropped to seconds. Nothing else about the build moved."',
  'The exchange settled that the beta stays open through the launch, because the launch depends on its feedback.',
  'Title: "The beta stays open through the launch"',
  'Body: "Closing it early would cut off the feedback the launch depends on. The invite link stays live and new signups keep coming."',
  'The exchange left two fixes for the same bug with no choice between them.',
  'Title: "Which fix should ship first?"',
  'Body: "Both fixes are on the table and the exchange did not pick one. The card holds the choice, not a verdict."',
  'Not a card: a title like "Retry Handling Improvements" over a body like "The retry logic was updated to handle more attempts." That names the mechanism and nothing else; nobody would open it.',
  'Answer in English.',
].join(' ');

export const buildDelegatorPrompt = ({ sessionTitle, projectLabel, objective, exchanges, cards, gateReason = '' }) => {
  const lines = ['The session:', ''];
  lines.push(`title: ${clip(sessionTitle, CANDIDATE_TITLE_CHAR_LIMIT) || '(untitled session)'}`);
  lines.push(`project: ${projectLabel || '(unknown)'}`);
  lines.push(`work unit: ${clip(objective, SUBJECT_OBJECTIVE_CHAR_LIMIT) || '(no goal)'}`);
  const angle = clip(gateReason, DELEGATOR_GATE_REASON_CHAR_LIMIT);
  if (angle) {
    lines.push('');
    lines.push(`The angle a reader would care about, spotted earlier: ${angle}`);
    lines.push('Lead the card with that angle, as far as the material below supports it.');
  }
  lines.push('');
  lines.push('The latest exchanges, oldest first:');
  for (const exchange of exchanges) {
    lines.push('');
    lines.push(`user asked: ${clip(exchange.request, DELEGATOR_EXCHANGE_CHAR_LIMIT) || '(no request recorded)'}`);
    lines.push(`the work answered: ${clip(exchange.reply, DELEGATOR_EXCHANGE_CHAR_LIMIT) || '(no answer recorded)'}`);
  }
  if (cards.length > 0) {
    lines.push('');
    lines.push('Existing cards this work may already have a record in:');
    for (const card of cards) {
      lines.push(`- id: ${card.id}`);
      lines.push(`  title: ${clip(card.title, CANDIDATE_TITLE_CHAR_LIMIT)}`);
      lines.push(`  body: ${clip(card.body, DELEGATOR_BODY_CHAR_LIMIT)}`);
    }
  }
  lines.push('');
  lines.push('Decide now.');
  return lines.join('\n');
};

// --- the card the reader writes ---------------------------------------------

/** How much of the reader's own note the card creator reads. */
export const AUTHORED_CONTEXT_CHAR_LIMIT = 4_000;
export const AUTHORED_TITLE_CHAR_LIMIT = 90;
export const AUTHORED_BODY_CHAR_LIMIT = 600;
export const AUTHORED_MAX_OUTPUT_TOKENS = 700;

export const AUTHORED_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'A hook a reader would stop to open, not a topic label' },
    body: { type: 'string', description: 'Reason to care first: the consequence, decision, or open question, then the detail that makes it concrete' },
    startSession: { type: 'boolean', description: 'Whether the note asks for work a session should carry out' },
  },
  required: ['title', 'body', 'startSession'],
  additionalProperties: false,
};

export const buildAuthoredCardSystemPrompt = () => [
  'You turn one note from the reader into a card in a feed of their own work.',
  'The note is the whole brief. It may hold a thought, a question, a plan, a task, or something the reader wants to find again later.',
  'The title is a hook a reader would stop to open, not a topic label. Lead with the surprising consequence, the question the note raises, or the choice the reader now faces. A short question is welcome. Never a bare noun phrase.',
  'The body is two or three sentences. Open with the reason to care: the consequence for the reader, the decision, or the question now in the reader\'s hands. The rest adds the one detail that makes it concrete. Never describe machinery or restate the title.',
  'A question the note raises but does not answer is a good hook. Keep it a question in the body too: say what the note holds and where it stops.',
  'Stay inside what the note says. Never invent a file, result, person, number, or decision. Never turn a guess into a result, however good the click.',
  'Set startSession true only when the note asks for work: to plan, build, investigate, change, or decide something. Set it false for thoughts to keep, references, observations, and questions the reader wants to revisit rather than run. When unsure, set it false.',
  'Speak about the subject, not as anyone: no "I", no "we". No headings, bullets, emoji, or colon-then-list.',
  'Answer in the language of the note.',
  'Return JSON only, exactly in this shape: {"title": "...", "body": "...", "startSession": true or false}',
].join(' ');

export const buildAuthoredCardPrompt = ({ context }) => [
  'The note:',
  '',
  clip(context, AUTHORED_CONTEXT_CHAR_LIMIT),
  '',
  'Write the card now.',
].join('\n');

// --- the setup behind a reader's card ----------------------------------------

export const CARD_PROJECT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    projectId: { type: 'string', description: 'The id of the best project, or empty when none fits' },
  },
  required: ['projectId'],
  additionalProperties: false,
};

export const CARD_SELECTION_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    modelProviderID: { type: 'string', description: 'The provider id of the chosen model, or empty for the default' },
    modelID: { type: 'string', description: 'The model id of the chosen model, or empty for the default' },
    agent: { type: 'string', description: 'The agent id, or empty for the default' },
  },
  required: ['modelProviderID', 'modelID', 'agent'],
  additionalProperties: false,
};

export const buildCardProjectSystemPrompt = () => [
  'You choose which configured project should hold the work described in one note from the reader.',
  'Answer with the exact project id from the list. Use an empty string only when no listed project fits.',
  'Use the note as the brief. A project label, folder name, or path that matches the subject is evidence.',
  'When the note is general and no project clearly fits, answer with an empty string.',
  'Return JSON only, exactly in this shape: {"projectId": "..."}',
].join(' ');

export const buildCardProjectPrompt = ({ context, projects = [], feedback = [] }) => {
  const lines = ['Configure the work for this note.', '', 'Note:', '', clip(context, AUTHORED_CONTEXT_CHAR_LIMIT)];
  if (projects.length > 0) {
    lines.push('', 'Projects:');
    for (const project of projects) {
      lines.push(`  ${project.id}: ${project.label || project.directory}`);
    }
  }
  if (feedback.length > 0) {
    lines.push('', 'Past choices on similar notes:');
    for (const item of feedback) {
      lines.push(`  ${item.kept ? 'Kept' : 'Changed'}: ${item.selection} for a note that began: ${item.note || 'unknown'}`);
    }
  }
  lines.push('', 'Choose the project now.');
  return lines.join('\n');
};

export const buildCardSelectionSystemPrompt = () => [
  'You choose the model and agent that should start work on one note from the reader.',
  'Answer with exact ids from the lists. Use empty strings to leave a choice at its default.',
  'Pick a capable coding model for work that changes a codebase. Pick a lighter model for a question, a judgment, or a short piece of writing.',
  'Pick an agent that can act when the note asks for work. Use an empty agent for a note that only asks for an answer.',
  'Return JSON only, exactly in this shape: {"modelProviderID": "...", "modelID": "...", "agent": "..."}',
].join(' ');

export const buildCardSelectionPrompt = ({ context, models = [], agents = [], feedback = [] }) => {
  const lines = ['Configure the session for this note.', '', 'Note:', '', clip(context, AUTHORED_CONTEXT_CHAR_LIMIT)];
  if (models.length > 0) {
    lines.push('', 'Models:');
    for (const model of models) {
      lines.push(`  ${model.providerID}/${model.id}: ${model.label || model.id}`);
    }
  }
  if (agents.length > 0) {
    lines.push('', 'Agents:');
    for (const agent of agents) {
      lines.push(`  ${agent.id}: ${agent.name || agent.id}`);
    }
  }
  if (feedback.length > 0) {
    lines.push('', 'Past choices on similar notes:');
    for (const item of feedback) {
      lines.push(`  ${item.kept ? 'Kept' : 'Changed'}: ${item.selection} for a note that began: ${item.note || 'unknown'}`);
    }
  }
  lines.push('', 'Choose the model and agent now.');
  return lines.join('\n');
};
