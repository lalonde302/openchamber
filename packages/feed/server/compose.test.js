import { describe, expect, it } from 'vitest';

import {
  ACTIVE_SESSION_WINDOW_MS,
  MAX_ANSWER_CARDS,
  MAX_CARD_POSTS,
  MAX_FEED_CARDS,
  MAX_QUESTION_CARDS,
  answerSnapshotFor,
  buildThreadCandidates,
  cardFor,
  cardSnapshotFor,
  composeCards,
  delegatedSnapshotFor,
  directoryLabel,
  ideaSnapshotFor,
  isPostFresh,
  normalizeGoal,
  normalizeSessionRow,
  orderCardsNewestFirst,
  parseStoredPosts,
  questionSnapshotsFor,
} from './compose.js';

const NOW = 1_700_000_000_000;

const session = (overrides = {}) => ({
  id: 'ses_one',
  title: 'Ship the feed',
  location: { directory: '/work/openchamber' },
  time: { created: NOW - 100_000, updated: NOW - 1_000, idle: NOW - 2_000 },
  metadata: {},
  ...overrides,
});

const goalMetadata = (goal = {}) => ({
  openchamber: {
    goal: {
      id: 'goal_1',
      status: 'active',
      objective: 'Ship the feed',
      objectiveFile: false,
      updatedAt: NOW - 5_000,
      ...goal,
    },
  },
});

const feedMetadata = (feed) => ({ openchamber: { feed } });

describe('normalizeGoal', () => {
  it('reads a complete goal', () => {
    expect(normalizeGoal(goalMetadata())).toEqual({
      id: 'goal_1',
      status: 'active',
      objective: 'Ship the feed',
      objectiveFile: false,
      updatedAt: NOW - 5_000,
    });
  });

  it('answers null for metadata without a usable goal', () => {
    expect(normalizeGoal(null)).toBeNull();
    expect(normalizeGoal({})).toBeNull();
    expect(normalizeGoal({ openchamber: null })).toBeNull();
    expect(normalizeGoal({ openchamber: { goal: {} } })).toBeNull();
    expect(normalizeGoal({ openchamber: { goal: { id: 'goal_1' } } })).toBeNull();
    expect(normalizeGoal({ openchamber: { goal: { status: 'active' } } })).toBeNull();
  });

  it('falls back to an empty objective and zero updatedAt', () => {
    const goal = normalizeGoal({ openchamber: { goal: { id: 'goal_1', status: 'paused' } } });
    expect(goal.objective).toBe('');
    expect(goal.updatedAt).toBe(0);
  });
});

describe('parseStoredPosts', () => {
  it('reads the posts chain', () => {
    expect(parseStoredPosts(feedMetadata({
      posts: [
        { id: 'post-a', text: 'First post', generatedAt: NOW - 500, parentId: null },
        { id: 'post-b', text: 'Second post', generatedAt: NOW - 100, parentId: 'post-a' },
      ],
    }))).toEqual([
      { id: 'post-a', text: 'First post', generatedAt: NOW - 500, parentId: null },
      { id: 'post-b', text: 'Second post', generatedAt: NOW - 100, parentId: 'post-a' },
    ]);
  });

  it('reads the legacy single update as the first post', () => {
    expect(parseStoredPosts(feedMetadata({ text: 'Tests are green', generatedAt: NOW - 500 })))
      .toEqual([{ id: `post-${(NOW - 500).toString(36)}`, text: 'Tests are green', generatedAt: NOW - 500, parentId: null }]);
  });

  it('prefers the posts chain over the legacy keys', () => {
    const metadata = feedMetadata({
      text: 'Legacy text',
      generatedAt: NOW - 900,
      posts: [{ id: 'post-a', text: 'Chain text', generatedAt: NOW - 500, parentId: null }],
    });
    expect(parseStoredPosts(metadata)).toEqual([
      { id: 'post-a', text: 'Chain text', generatedAt: NOW - 500, parentId: null },
    ]);
  });

  it('answers empty when nothing usable is stored', () => {
    expect(parseStoredPosts(null)).toEqual([]);
    expect(parseStoredPosts({})).toEqual([]);
    expect(parseStoredPosts(feedMetadata({}))).toEqual([]);
    expect(parseStoredPosts(feedMetadata({ posts: [] }))).toEqual([]);
    // A malformed entry is dropped, not fatal: one bad post must not erase the
    // readable ones.
    expect(parseStoredPosts(feedMetadata({
      posts: [
        { text: 'No id', generatedAt: NOW },
        { id: 'post-a', text: '   ', generatedAt: NOW },
        { id: 'post-b', text: 'Kept', generatedAt: NOW, parentId: null },
      ],
    }))).toEqual([{ id: 'post-b', text: 'Kept', generatedAt: NOW, parentId: null }]);
  });
});

describe('isPostFresh', () => {
  const card = (overrides = {}) => ({
    sourceIdleAt: NOW - 2_000,
    sourceGoalId: null,
    goalUpdatedAt: 0,
    ...overrides,
  });

  it('is fresh while no turn ended after the post', () => {
    expect(isPostFresh({ post: { sourceIdleAt: NOW - 2_000 }, card: card() })).toBe(true);
  });

  it('goes stale when a turn ended after the post', () => {
    expect(isPostFresh({ post: { sourceIdleAt: NOW - 3_000 }, card: card() })).toBe(false);
  });

  it('goes stale when the goal changed after the post', () => {
    const withGoal = card({ sourceGoalId: 'goal_1', goalUpdatedAt: NOW - 100 });
    expect(isPostFresh({
      post: { sourceIdleAt: NOW - 2_000, sourceGoalId: 'goal_1', goalUpdatedAt: NOW - 500 },
      card: withGoal,
    })).toBe(false);
  });

  it('goes stale when the post belongs to another goal', () => {
    const withGoal = card({ sourceGoalId: 'goal_2', goalUpdatedAt: NOW - 100 });
    expect(isPostFresh({
      post: { sourceIdleAt: NOW - 2_000, sourceGoalId: 'goal_1', goalUpdatedAt: NOW - 100 },
      card: withGoal,
    })).toBe(false);
  });

  it('is not fresh without a post', () => {
    expect(isPostFresh({ post: null, card: card() })).toBe(false);
  });
});

describe('directoryLabel', () => {
  it('names the last path segment', () => {
    expect(directoryLabel('/work/openchamber')).toBe('openchamber');
    expect(directoryLabel('/')).toBe('/');
    expect(directoryLabel('')).toBe('');
    expect(directoryLabel(null)).toBe('');
  });
});

describe('normalizeSessionRow', () => {
  it('reduces a wire record to the fields the feed reads', () => {
    const row = normalizeSessionRow(session({ parentID: 'ses_parent', model: { providerID: 'p', id: 'm' } }));
    expect(row.id).toBe('ses_one');
    expect(row.directory).toBe('/work/openchamber');
    expect(row.parentID).toBe('ses_parent');
    expect(row.model).toEqual({ providerID: 'p', id: 'm' });
    expect(row.time).toEqual({ updated: NOW - 1_000, idle: NOW - 2_000, archived: 0 });
  });

  it('defaults missing fields', () => {
    const row = normalizeSessionRow({ id: 'ses_two' });
    expect(row.title).toBe('');
    expect(row.directory).toBe('');
    expect(row.parentID).toBeNull();
    expect(row.metadata).toBeNull();
    expect(row.time).toEqual({ updated: 0, idle: 0, archived: 0 });
  });
});

describe('composeCards', () => {
  it('keeps a goal session however old it is', () => {
    const old = session({ id: 'ses_old', metadata: goalMetadata(), time: { updated: NOW - ACTIVE_SESSION_WINDOW_MS * 10, idle: 0, archived: 0 } });
    const cards = composeCards({ sessions: [old], archived: new Set(), now: NOW });
    expect(cards.map((entry) => entry.row.id)).toEqual(['ses_old']);
  });

  it('drops a goal-less session older than the active window', () => {
    const old = session({ id: 'ses_old', time: { updated: NOW - ACTIVE_SESSION_WINDOW_MS - 1, idle: 0, archived: 0 } });
    expect(composeCards({ sessions: [old], archived: new Set(), now: NOW })).toEqual([]);
  });

  it('drops archived, subagent and untitled sessions', () => {
    const archivedStamp = session({ id: 'ses_stamp', time: { updated: NOW, idle: 0, archived: NOW } });
    const archivedSet = session({ id: 'ses_set' });
    const subagent = session({ id: 'ses_sub', parentID: 'ses_one' });
    const untitled = session({ id: 'ses_untitled', title: '   ' });
    const kept = session({ id: 'ses_kept' });
    const cards = composeCards({
      sessions: [archivedStamp, archivedSet, subagent, untitled, kept],
      archived: new Set(['ses_set']),
      now: NOW,
    });
    expect(cards.map((entry) => entry.row.id)).toEqual(['ses_kept']);
  });

  it('orders by last activity, newest first', () => {
    const older = session({ id: 'ses_older', time: { updated: NOW - 10_000, idle: 0, archived: 0 } });
    const newer = session({ id: 'ses_newer', time: { updated: NOW - 1_000, idle: 0, archived: 0 } });
    const cards = composeCards({ sessions: [older, newer], archived: new Set(), now: NOW });
    expect(cards.map((entry) => entry.row.id)).toEqual(['ses_newer', 'ses_older']);
  });

  it('caps the list but never drops a goal', () => {
    const sessions = [];
    for (let index = 0; index < MAX_FEED_CARDS + 5; index += 1) {
      sessions.push(session({ id: `ses_${index}`, time: { updated: NOW - index, idle: 0, archived: 0 } }));
    }
    const oldestGoal = session({
      id: 'ses_goal',
      metadata: goalMetadata(),
      time: { updated: NOW - 10_000_000, idle: 0, archived: 0 },
    });
    sessions.push(oldestGoal);
    const cards = composeCards({ sessions, archived: new Set(), now: NOW });
    expect(cards.length).toBe(MAX_FEED_CARDS + 1);
    expect(cards.map((entry) => entry.row.id)).toContain('ses_goal');
  });

  it('answers an empty list for no sessions', () => {
    expect(composeCards({ sessions: null, archived: new Set(), now: NOW })).toEqual([]);
    expect(composeCards({ sessions: [], archived: new Set(), now: NOW })).toEqual([]);
  });
});

describe('cardFor', () => {
  const snapshot = (entry, objectiveText = '') =>
    cardSnapshotFor({ row: entry.row, goal: entry.goal, objectiveText });

  it('shapes a goal card with its objective excerpt', () => {
    const entry = composeCards({ sessions: [session({ metadata: goalMetadata() })], archived: new Set(), now: NOW })[0];
    const card = cardFor({ card: snapshot(entry), posts: [] });
    expect(card).toEqual({
      id: 'ses_one',
      sessionId: 'ses_one',
      sessionTitle: 'Ship the feed',
      labelKey: null,
      title: 'Ship the feed',
      directoryLabel: 'openchamber',
      createdAt: NOW - 1_000,
      updatedAt: NOW - 1_000,
      body: null,
      answeredComment: null,
      goal: { status: 'active', objectiveExcerpt: 'Ship the feed' },
      posts: [],
      latestFresh: false,
      issue: null,
      formId: null,
      canPost: true,
      canShowMedia: true,
      canPlayVideo: false,
      commentCount: 0,
      liked: false,
    });
  });

  it('uses the file objective when the metadata carries none', () => {
    const entry = composeCards({
      sessions: [session({ metadata: goalMetadata({ objective: '', objectiveFile: true }) })],
      archived: new Set(),
      now: NOW,
    })[0];
    const card = cardFor({ card: snapshot(entry, 'Objective from the file'), posts: [] });
    expect(card.goal.objectiveExcerpt).toBe('Objective from the file');
  });

  it('marks the newest post fresh or stale', () => {
    const entry = composeCards({ sessions: [session({ metadata: goalMetadata() })], archived: new Set(), now: NOW })[0];
    const stored = snapshot(entry);
    const post = (sourceIdleAt) => ({
      id: 'post-a',
      text: 'green',
      generatedAt: NOW - 500,
      parentId: null,
      sourceIdleAt,
      sourceGoalId: 'goal_1',
      goalUpdatedAt: NOW - 5_000,
    });
    const fresh = cardFor({ card: stored, posts: [post(NOW - 2_000)] });
    const stale = cardFor({ card: stored, posts: [post(NOW - 3_000)] });
    expect(fresh.posts).toEqual([{ id: 'post-a', text: 'green', generatedAt: NOW - 500, parentId: null }]);
    expect(fresh.latestFresh).toBe(true);
    expect(stale.latestFresh).toBe(false);
  });

  it('caps the posts it sends at the newest ones', () => {
    const entry = composeCards({ sessions: [session()], archived: new Set(), now: NOW })[0];
    const stored = snapshot(entry);
    const posts = Array.from({ length: MAX_CARD_POSTS + 3 }, (_, index) => ({
      id: `post-${index}`,
      text: `Post ${index}`,
      generatedAt: NOW - 1_000 + index,
      parentId: index === 0 ? null : `post-${index - 1}`,
      sourceIdleAt: NOW - 2_000,
    }));
    const card = cardFor({ card: stored, posts });
    expect(card.posts).toHaveLength(MAX_CARD_POSTS);
    expect(card.posts[0].id).toBe('post-3');
    expect(card.posts[MAX_CARD_POSTS - 1].id).toBe(`post-${MAX_CARD_POSTS + 2}`);
    expect(card.latestFresh).toBe(true);
  });

  it('shapes a fallback card without a goal', () => {
    const entry = composeCards({ sessions: [session()], archived: new Set(), now: NOW })[0];
    const card = cardFor({ card: snapshot(entry, 'ignored'), posts: [] });
    expect(card.labelKey).toBeNull();
    expect(card.goal).toBeNull();
    expect(card.canPost).toBe(true);
  });

  it('shapes a suggestion with its label and facets', () => {
    const card = cardFor({
      card: ideaSnapshotFor({
        idea: {
          id: 'idea-abc',
          fingerprint: 'fp',
          title: 'Decide the empty state',
          body: 'Pick the words the feed shows when there is nothing yet.',
          sourceSessionId: 'ses_one',
          sourceIssue: { identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' },
          createdAt: NOW,
        },
        sourceRow: normalizeSessionRow(session()),
      }),
      posts: [],
      commentCount: 3,
    });
    expect(card.labelKey).toBe('feed.idea.kicker');
    expect(card.canPost).toBe(false);
    expect(card.canShowMedia).toBe(false);
    expect(card.commentCount).toBe(3);
    expect(card.body).toBe('Pick the words the feed shows when there is nothing yet.');
    expect(card.issue).toEqual({ identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' });
  });

  it('shapes a delegated card around its own record and weak sources', () => {
    const card = cardFor({
      card: delegatedSnapshotFor({
        card: {
          id: 'delegated-abc',
          fingerprint: 'fp-abc',
          title: 'Event-driven delegator',
          body: 'The feed gains cards written from session signals.',
          directoryLabel: 'openchamber',
          sources: [{ id: 'ses_one', title: 'Ship the feed' }],
          createdAt: NOW,
          updatedAt: NOW,
          lastSignalAt: NOW,
        },
      }),
      posts: [],
    });
    expect(card).toEqual({
      id: 'delegated-abc',
      sessionId: 'ses_one',
      sessionTitle: '',
      labelKey: 'feed.delegated.kicker',
      title: 'Event-driven delegator',
      directoryLabel: 'openchamber',
      createdAt: NOW,
      updatedAt: NOW,
      body: 'The feed gains cards written from session signals.',
      answeredComment: null,
      goal: null,
      posts: [],
      latestFresh: false,
      issue: null,
      formId: null,
      sources: [{ sessionId: 'ses_one', title: 'Ship the feed' }],
      canPost: false,
      canShowMedia: false,
      canPlayVideo: false,
      commentCount: 0,
      liked: false,
    });
  });

  it('names no session when a delegated card has no sources', () => {
    const card = cardFor({
      card: delegatedSnapshotFor({
        card: {
          id: 'delegated-abc',
          fingerprint: 'fp-abc',
          title: 'A decision without a session',
          body: 'Still a card.',
          directoryLabel: 'openchamber',
          sources: [],
          createdAt: NOW,
          updatedAt: NOW,
          lastSignalAt: NOW,
        },
      }),
      posts: [],
    });
    expect(card.sessionId).toBe('');
    expect(card.sources).toBeUndefined();
  });

  it('keeps the label the record writer stamped', () => {
    const card = cardFor({
      card: delegatedSnapshotFor({
        card: {
          id: 'authored-abc',
          fingerprint: 'fp-authored',
          labelKey: 'feed.authored.kicker',
          title: 'A card from a note',
          body: 'Written from what the reader typed.',
          directoryLabel: '',
          sources: [],
          createdAt: NOW,
          updatedAt: NOW,
          lastSignalAt: NOW,
        },
      }),
      posts: [],
    });
    expect(card.labelKey).toBe('feed.authored.kicker');
    expect(card.sessionId).toBe('');
  });
});

describe('questionSnapshotsFor', () => {
  it('turns a pending form into a card for the session it blocks', () => {
    const cards = questionSnapshotsFor({
      sessions: [session()],
      archived: new Set(),
      pending: {
        ses_one: { forms: [{ id: 'form_1', sessionID: 'ses_one', title: 'Pick a branch name' }] },
      },
    });
    expect(cards).toEqual([{
      id: 'question-form_1',
      work: false,
      labelKey: 'feed.question.kicker',
      askable: true,
      replyTo: '',
      sourceSessionId: 'ses_one',
      sources: [],
      sourceGoalId: null,
      sessionTitle: 'Ship the feed',
      title: 'Pick a branch name',
      directoryLabel: 'openchamber',
      goalStatus: null,
      objectiveExcerpt: '',
      body: '',
      answerComment: '',
      issue: null,
      formId: 'form_1',
      fingerprint: '',
      createdAt: NOW - 1_000,
      sourceUpdatedAt: NOW - 1_000,
      sourceIdleAt: 0,
      goalUpdatedAt: 0,
    }]);
  });

  it('falls back to the session title when the form has none', () => {
    const cards = questionSnapshotsFor({
      sessions: [session()],
      archived: new Set(),
      pending: { ses_one: { forms: [{ id: 'form_1', sessionID: 'ses_one' }] } },
    });
    expect(cards[0].title).toBe('Ship the feed');
  });

  it('leaves out forms on archived, subagent and unknown sessions', () => {
    const pending = {
      ses_set: { forms: [{ id: 'form_set', title: 'Archived' }] },
      ses_sub: { forms: [{ id: 'form_sub', title: 'Subagent' }] },
      ses_missing: { forms: [{ id: 'form_missing', title: 'Gone' }] },
    };
    const cards = questionSnapshotsFor({
      sessions: [session({ id: 'ses_set' }), session({ id: 'ses_sub', parentID: 'ses_one' })],
      archived: new Set(['ses_set']),
      pending,
    });
    expect(cards).toEqual([]);
  });

  it('caps the list and keeps the most recently moved session first', () => {
    const sessions = [];
    const pending = {};
    for (let index = 0; index < MAX_QUESTION_CARDS + 2; index += 1) {
      const id = `ses_${index}`;
      sessions.push(session({ id, time: { updated: NOW - index, idle: 0, archived: 0 } }));
      pending[id] = { forms: [{ id: `form_${index}`, title: `Question ${index}` }] };
    }
    const cards = questionSnapshotsFor({ sessions, archived: new Set(), pending });
    expect(cards).toHaveLength(MAX_QUESTION_CARDS);
    expect(cards[0].sourceSessionId).toBe('ses_0');
  });
});

describe('orderCardsNewestFirst', () => {
  const entry = (id, kind, at = NOW, createdAt = at) => ({
    card: {
      id,
      sourceUpdatedAt: at,
      createdAt,
      work: kind === 'session',
      formId: kind === 'question' ? 'form_1' : null,
      replyTo: kind === 'answer' ? 'parent-card' : '',
    },
  });

  it('orders every eligible card by update time, newest first', () => {
    const merged = orderCardsNewestFirst({
      questions: [entry('question-old', 'question', NOW - 2_000)],
      answers: [entry('answer-new', 'answer', NOW - 500)],
      records: [entry('record', 'record', NOW - 100)],
      sessions: [entry('ses-old', 'session', NOW - 3_000), entry('ses-new', 'session', NOW - 1_000)],
    });
    expect(merged.map((item) => item.card.id)).toEqual([
      'record',
      'answer-new',
      'ses-new',
      'question-old',
      'ses-old',
    ]);
  });

  it('breaks equal update times by creation time and keeps composition order on exact ties', () => {
    const merged = orderCardsNewestFirst({
      records: [
        entry('z', 'record', NOW, NOW - 2_000),
        entry('first-tie', 'record', NOW, NOW - 1_000),
        entry('second-tie', 'record', NOW, NOW - 1_000),
      ],
    });
    expect(merged.map((item) => item.card.id)).toEqual(['first-tie', 'second-tie', 'z']);
  });

  it('keeps the eligibility caps and the newest card within each group', () => {
    const questions = Array.from({ length: MAX_QUESTION_CARDS + 2 }, (_, index) => entry(`q-${index}`, 'question', NOW - index));
    const answers = Array.from({ length: MAX_ANSWER_CARDS + 2 }, (_, index) => entry(`a-${index}`, 'answer', NOW - index));
    const records = Array.from({ length: 12 }, (_, index) => entry(`r-${index}`, 'record', NOW - index));
    const merged = orderCardsNewestFirst({ questions, answers, records });
    const ids = merged.map((item) => item.card.id);

    expect(merged).toHaveLength(MAX_QUESTION_CARDS + MAX_ANSWER_CARDS + 9);
    expect(ids).toContain('q-0');
    expect(ids).not.toContain('q-5');
    expect(ids).toContain('a-0');
    expect(ids).not.toContain('a-4');
    expect(ids).toContain('r-0');
    expect(ids).not.toContain('r-9');
  });

  it('returns the same order for the same pool every time', () => {
    const groups = () => ({
      sessions: Array.from({ length: 8 }, (_, index) => entry(`ses_${index}`, 'session', NOW - index)),
    });
    const first = orderCardsNewestFirst(groups()).map((item) => item.card.id);
    const again = orderCardsNewestFirst(groups()).map((item) => item.card.id);
    expect(again).toEqual(first);
  });
});

describe('ideaSnapshotFor', () => {
  it('shapes a stored suggestion as a card grounded in its source session', () => {
    const card = ideaSnapshotFor({
      idea: {
        id: 'idea-abc',
        fingerprint: 'fp',
        title: 'Decide the empty state',
        body: 'The feed says nothing to show yet; pick the words it should use.',
        sourceSessionId: 'ses_one',
        sourceIssue: { identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' },
        createdAt: NOW,
      },
      sourceRow: normalizeSessionRow(session()),
    });
    expect(card).toEqual({
      id: 'idea-abc',
      work: false,
      labelKey: 'feed.idea.kicker',
      askable: true,
      replyTo: '',
      sourceSessionId: 'ses_one',
      sources: [],
      sourceGoalId: null,
      sessionTitle: 'Ship the feed',
      title: 'Decide the empty state',
      directoryLabel: 'openchamber',
      goalStatus: null,
      objectiveExcerpt: '',
      body: 'The feed says nothing to show yet; pick the words it should use.',
      answerComment: '',
      issue: { identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' },
      formId: null,
      fingerprint: 'fp',
      createdAt: NOW,
      sourceUpdatedAt: NOW,
      sourceIdleAt: 0,
      goalUpdatedAt: 0,
    });
  });
});

describe('answerSnapshotFor', () => {
  it('shapes a stored reply as a card carrying the comment it answered', () => {
    const card = answerSnapshotFor({
      answer: {
        id: 'answer-abc',
        cardId: 'ses_one',
        commentId: 'answer-abc:comment',
        comment: 'What does the feed show now?',
        text: 'It lists goals.',
        depth: 1,
        sourceSessionIds: ['ses_two'],
        createdAt: NOW,
      },
      sourceRow: normalizeSessionRow(session()),
    });
    expect(card).toEqual({
      id: 'answer-abc',
      work: false,
      labelKey: 'feed.answer.kicker',
      askable: true,
      replyTo: 'ses_one',
      sourceSessionId: 'ses_one',
      sources: [],
      sourceGoalId: null,
      sessionTitle: 'Ship the feed',
      title: 'Ship the feed',
      directoryLabel: 'openchamber',
      goalStatus: null,
      objectiveExcerpt: '',
      body: 'It lists goals.',
      answerComment: 'What does the feed show now?',
      issue: null,
      formId: null,
      fingerprint: '',
      createdAt: NOW,
      sourceUpdatedAt: NOW,
      sourceIdleAt: 0,
      goalUpdatedAt: 0,
    });
  });
});

describe('buildThreadCandidates', () => {
  it('leaves out the subject, archived and subagent sessions', () => {
    const candidates = buildThreadCandidates({
      sessions: [
        session({ id: 'ses_subject' }),
        session({ id: 'ses_other', title: 'Other work' }),
        session({ id: 'ses_set' }),
        session({ id: 'ses_sub', parentID: 'ses_subject' }),
      ],
      archived: new Set(['ses_set']),
      subjectId: 'ses_subject',
    });
    expect(candidates.map((candidate) => candidate.sessionId)).toEqual(['ses_other']);
  });

  it('marks a candidate that carries a goal', () => {
    const candidates = buildThreadCandidates({
      sessions: [session({ id: 'ses_subject' }), session({ id: 'ses_goal', metadata: goalMetadata() })],
      archived: new Set(),
      subjectId: 'ses_subject',
    });
    expect(candidates).toEqual([
      {
        sessionId: 'ses_goal',
        title: 'Ship the feed',
        directoryLabel: 'openchamber',
        updatedAt: NOW - 1_000,
        kind: 'goal',
      },
    ]);
  });

  it('caps the candidate list at the most recent', () => {
    const sessions = [session({ id: 'ses_subject' })];
    for (let index = 0; index < 200; index += 1) {
      sessions.push(session({ id: `ses_${index}`, time: { updated: NOW - index, idle: 0, archived: 0 } }));
    }
    const candidates = buildThreadCandidates({ sessions, archived: new Set(), subjectId: 'ses_subject' });
    expect(candidates.length).toBe(150);
    expect(candidates[0].sessionId).toBe('ses_0');
  });
});
