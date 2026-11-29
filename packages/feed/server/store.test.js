import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadSqliteOpener } from './sqlite.js';

import { MAX_STORED_POSTS } from './compose.js';
import { MAX_CARD_COMMENTS, MAX_COMMENTS, MAX_COMMENT_AGE_MS, MAX_MODEL_CALLS, MAX_MODEL_CALL_AGE_MS, createFeedStore, openFeedStore } from './store.js';

const NOW = 1_700_000_000_000;

const openMemoryStore = () => {
  const open = loadSqliteOpener();
  if (!open) throw new Error('SQLite is required for feed store tests');
  return openFeedStore(open(':memory:'), { now: () => NOW });
};

const card = (overrides = {}) => ({
  id: 'ses_one',
  work: true,
  labelKey: null,
  askable: true,
  replyTo: '',
  sourceSessionId: 'ses_one',
  sources: [],
  sourceGoalId: null,
  sessionTitle: 'Ship the feed',
  title: 'Ship the feed',
  directoryLabel: 'openchamber',
  goalStatus: null,
  objectiveExcerpt: '',
  body: '',
  answerComment: '',
  issue: null,
  formId: null,
  fingerprint: '',
  sourceUpdatedAt: NOW - 1_000,
  sourceIdleAt: NOW - 2_000,
  goalUpdatedAt: 0,
  ...overrides,
});

const goalCard = (overrides = {}) => card({
  sourceGoalId: 'goal_1',
  goalStatus: 'active',
  objectiveExcerpt: 'Ship the feed',
  goalUpdatedAt: NOW - 5_000,
  ...overrides,
});

const post = (overrides = {}) => ({
  id: 'post-a',
  text: 'Tests are green',
  generatedAt: NOW - 500,
  parentId: null,
  sourceIdleAt: NOW - 2_000,
  sourceGoalId: null,
  goalUpdatedAt: 0,
  ...overrides,
});

const legacy = (overrides = {}) => ({
  id: 'post-a',
  text: 'Legacy caption',
  generatedAt: NOW - 500,
  parentId: null,
  ...overrides,
});

describe('syncCards', () => {
  it('stores a card snapshot and reads it back with its posts', () => {
    const store = openMemoryStore();
    store.syncCards([{ ...goalCard(), legacyPosts: [legacy(), legacy({ id: 'post-b', text: 'Second', parentId: 'post-a' })] }]);

    const stored = store.readCards(['ses_one']).get('ses_one');
    expect(stored.card).toEqual(goalCard());
    expect(stored.posts.map((item) => item.id)).toEqual(['post-a', 'post-b']);
    expect(store.readImportedCardIds()).toEqual(new Set(['ses_one']));
  });

  it('hides cards a full pass no longer contains and brings them back with their posts', () => {
    const store = openMemoryStore();
    store.syncCards([{ ...card(), legacyPosts: [legacy()] }], { hideMissing: true });

    expect(store.readCards(['ses_one']).size).toBe(1);

    store.syncCards([card({ id: 'ses_two', sourceSessionId: 'ses_two' })], { hideMissing: true });
    expect(store.readCards(['ses_one', 'ses_two']).size).toBe(1);

    store.syncCards([card({ id: 'ses_two', sourceSessionId: 'ses_two' }), card()], { hideMissing: true });
    const restored = store.readCards(['ses_one', 'ses_two']);
    expect(restored.size).toBe(2);
    expect(restored.get('ses_one').posts.map((item) => item.id)).toEqual(['post-a']);
  });

  it('keeps a single-card write from hiding the rest of the feed', () => {
    const store = openMemoryStore();
    store.syncCards([{ ...card(), legacyPosts: [legacy()] }, card({ id: 'ses_two', sourceSessionId: 'ses_two' })], { hideMissing: true });
    store.syncCards([card()]);
    store.appendPost('ses_one', post({ id: 'post-new', text: 'Fresh', sourceIdleAt: NOW - 1_000 }));

    expect(store.readCards(['ses_one', 'ses_two']).size).toBe(2);
    expect(store.readPosts('ses_one').map((item) => item.id)).toEqual(['post-a', 'post-new']);
  });

  it('imports legacy posts once, so a later write cannot resurrect trimmed ones', () => {
    const store = openMemoryStore();
    const oldest = Array.from({ length: MAX_STORED_POSTS + 2 }, (_, index) => legacy({
      id: `post-${index}`,
      text: `Post ${index}`,
      generatedAt: NOW - 10_000 + index,
    }));
    store.syncCards([{ ...card(), legacyPosts: oldest }]);

    const first = store.readPosts('ses_one');
    expect(first).toHaveLength(MAX_STORED_POSTS);
    expect(first[0].id).toBe('post-2');
    expect(first.at(-1).id).toBe(`post-${MAX_STORED_POSTS + 1}`);

    store.syncCards([{ ...card(), legacyPosts: oldest }]);
    const again = store.readPosts('ses_one');
    expect(again.map((item) => item.id)).toEqual(first.map((item) => item.id));
  });

  it('refuses a card without an id or a source session', () => {
    const store = openMemoryStore();
    expect(() => store.syncCards([{ ...card(), id: '' }])).toThrow();
    expect(() => store.syncCards([{ ...card(), sourceSessionId: '' }])).toThrow();
  });
});

describe('appendPost', () => {
  it('chains posts and keeps the newest ones only', () => {
    const store = openMemoryStore();
    store.syncCards([card()]);
    for (let index = 0; index < MAX_STORED_POSTS + 2; index += 1) {
      store.appendPost('ses_one', post({
        id: `post-${index}`,
        text: `Post ${index}`,
        generatedAt: NOW - 10_000 + index,
        parentId: index === 0 ? null : `post-${index - 1}`,
      }));
    }

    const posts = store.readPosts('ses_one');
    expect(posts).toHaveLength(MAX_STORED_POSTS);
    expect(posts[0].id).toBe('post-2');
    expect(posts.at(-1).parentId).toBe(`post-${MAX_STORED_POSTS}`);
  });

  it('ignores a post id the card already holds', () => {
    const store = openMemoryStore();
    store.syncCards([{ ...card(), legacyPosts: [legacy()] }]);
    store.appendPost('ses_one', post({ id: 'post-a', text: 'Duplicate', sourceIdleAt: NOW - 1_000 }));

    expect(store.readPosts('ses_one')).toHaveLength(1);
    expect(store.readPosts('ses_one')[0].text).toBe('Legacy caption');
  });

  it('refuses a post without text or a generation time', () => {
    const store = openMemoryStore();
    store.syncCards([card()]);
    expect(() => store.appendPost('ses_one', post({ text: '  ' }))).toThrow();
    expect(() => store.appendPost('ses_one', post({ generatedAt: 0 }))).toThrow();
    expect(store.readPosts('ses_one')).toEqual([]);
  });
});

describe('readCards', () => {
  it('answers an empty map for no cards and for ids the store does not hold', () => {
    const store = openMemoryStore();
    expect(store.readCards([]).size).toBe(0);
    expect(store.readCards(['ses_missing']).size).toBe(0);
  });

  it('counts the comments each card holds', () => {
    const store = openMemoryStore();
    store.syncCards([card(), card({ id: 'ses_two', sourceSessionId: 'ses_two', title: 'Other' })]);
    store.appendComments('ses_one', [
      { id: 'cmt-1', role: 'user', text: 'Hi', at: NOW - 10, outcome: 'asked', targetSessionId: 'ses_one', messageId: 'm1', answerId: null },
      { id: 'cmt-2', role: 'assistant', text: 'Hello', at: NOW - 9, outcome: null, targetSessionId: null, messageId: null, answerId: null },
    ]);

    const stored = store.readCards(['ses_one', 'ses_two']);
    expect(stored.get('ses_one').commentCount).toBe(2);
    expect(stored.get('ses_two').commentCount).toBe(0);
  });
});

describe('every card, by attachment', () => {
  const idea = (overrides = {}) => card({
    id: 'idea-abc',
    work: false,
    labelKey: 'feed.idea.kicker',
    askable: true,
    title: 'Decide the empty state',
    body: 'Pick the words the feed shows when there is nothing yet.',
    issue: { identifier: '#12', title: 'Empty feed', url: 'https://example.test/12' },
    fingerprint: 'fp',
    ...overrides,
  });
  const question = (overrides = {}) => card({
    id: 'question-form_1',
    work: false,
    labelKey: 'feed.question.kicker',
      askable: true,
    title: 'Pick a branch name',
    formId: 'form_1',
    ...overrides,
  });
  const answer = (overrides = {}) => card({
    id: 'answer-abc',
    work: false,
    labelKey: 'feed.answer.kicker',
      askable: true,
    replyTo: 'ses_one',
    title: 'Ship the feed',
    body: 'It lists goals.',
    answerComment: 'What does the feed show now?',
    ...overrides,
  });

  it('refuses a card without an id', () => {
    const store = openMemoryStore();
    expect(() => store.syncCards([{ id: '' }])).toThrow('a feed card needs an id');
  });

  it('refuses a card that carries a session\'s work without naming it', () => {
    const store = openMemoryStore();
    expect(() => store.syncCards([card({ sourceSessionId: '' })]))
      .toThrow('a card that carries a session\'s work names that session');
  });

  it('stores a card that names no session when it is not the session\'s work', () => {
    const store = openMemoryStore();
    store.syncCards([idea({ sourceSessionId: '', sources: [] })]);
    const stored = store.readCards(['idea-abc']);
    expect(stored.get('idea-abc').card.sourceSessionId).toBe('');
  });

  it('round-trips a suggestion, a question and a reply with their facets', () => {
    const store = openMemoryStore();
    store.syncCards([idea(), question(), answer()]);

    const stored = store.readCards(['idea-abc', 'question-form_1', 'answer-abc']);
    expect(stored.get('idea-abc').card).toEqual(idea());
    expect(stored.get('question-form_1').card).toEqual(question());
    expect(stored.get('answer-abc').card).toEqual(answer());
  });

  it('hides every kind a pass no longer contains and brings them back', () => {
    const store = openMemoryStore();
    store.syncCards([idea(), card()], { hideMissing: true });
    expect(store.readCards(['idea-abc', 'ses_one']).size).toBe(2);

    store.syncCards([card()], { hideMissing: true });
    expect(store.readCards(['idea-abc']).size).toBe(0);
    expect(store.readCards(['ses_one']).size).toBe(1);

    store.syncCards([card(), idea()], { hideMissing: true });
    expect(store.readCards(['idea-abc']).size).toBe(1);
  });

  it('does not import legacy posts into a card that cannot post', () => {
    const store = openMemoryStore();
    store.syncCards([{ ...idea(), legacyPosts: [legacy()] }]);

    expect(store.readPosts('idea-abc')).toEqual([]);
  });

  it('refuses a card without an id, and work without a session to name', () => {
    const store = openMemoryStore();
    expect(() => store.syncCards([card({ id: '' })])).toThrow();
    expect(() => store.syncCards([card({ sourceSessionId: '' })])).toThrow();
    // A card that is not the session's work may name no session at all.
    expect(() => store.syncCards([card({ work: false, sourceSessionId: '' })])).not.toThrow();
  });
});

describe('comments', () => {
  const comment = (overrides = {}) => ({
    id: 'cmt-1',
    role: 'user',
    text: 'What does this card mean?',
    at: NOW - 1_000,
    outcome: 'asked',
    targetSessionId: 'ses_one',
    messageId: 'msg_1',
    answerId: null,
    ...overrides,
  });

  it('stores a thread and reads it back oldest first', () => {
    const store = openMemoryStore();
    store.appendComments('ses_one', [
      comment({ id: 'cmt-2', role: 'assistant', text: 'It lists your goals.', at: NOW - 900, outcome: null, targetSessionId: null, messageId: null, answerId: 'answer-1' }),
      comment({ id: 'cmt-1' }),
    ]);

    expect(store.readComments('ses_one').map((row) => row.id)).toEqual(['cmt-1', 'cmt-2']);
    expect(store.readComments('ses_one')[0]).toEqual({
      id: 'cmt-1',
      cardId: 'ses_one',
      role: 'user',
      text: 'What does this card mean?',
      at: NOW - 1_000,
      outcome: 'asked',
      targetSessionId: 'ses_one',
      messageId: 'msg_1',
      answerId: null,
    });
  });

  it('keeps threads of different cards apart', () => {
    const store = openMemoryStore();
    store.appendComments('ses_one', [comment()]);
    store.appendComments('idea-abc', [comment({ id: 'cmt-9', text: 'About the idea' })]);

    expect(store.readComments('ses_one').map((row) => row.id)).toEqual(['cmt-1']);
    expect(store.readComments('idea-abc').map((row) => row.id)).toEqual(['cmt-9']);
    expect(store.readComments('ses_missing')).toEqual([]);
  });

  it('ignores a comment id the card already holds', () => {
    const store = openMemoryStore();
    store.appendComments('ses_one', [comment()]);
    store.appendComments('ses_one', [comment({ text: 'Rewritten' })]);

    expect(store.readComments('ses_one')).toHaveLength(1);
    expect(store.readComments('ses_one')[0].text).toBe('What does this card mean?');
  });

  it('drops rows without an id, a role it knows, text, or a time', () => {
    const store = openMemoryStore();
    store.appendComments('ses_one', [
      comment({ id: '' }),
      comment({ role: 'system' }),
      comment({ text: '  ' }),
      comment({ at: 0 }),
      comment({ id: 'cmt-2' }),
    ]);

    expect(store.readComments('ses_one').map((row) => row.id)).toEqual(['cmt-2']);
  });

  it('keeps the newest comments per card and across the table', () => {
    const store = openMemoryStore();
    for (let index = 0; index < MAX_CARD_COMMENTS + 2; index += 1) {
      store.appendComments('ses_one', [comment({ id: `cmt-${index}`, at: NOW - 10_000 + index })]);
    }
    expect(store.readComments('ses_one')).toHaveLength(MAX_CARD_COMMENTS);
    expect(store.readComments('ses_one')[0].id).toBe('cmt-2');

    // Eight full threads overflow the table cap: the oldest cards' rows leave.
    for (let card = 0; card < 8; card += 1) {
      const cardId = `idea-${card}`;
      for (let index = 0; index < MAX_CARD_COMMENTS; index += 1) {
        store.appendComments(cardId, [comment({ id: `cmt-${index}`, text: 'Idea comment' })]);
      }
    }
    expect(store.readComments('idea-0')).toEqual([]);
    let total = 0;
    for (let card = 0; card < 8; card += 1) total += store.readComments(`idea-${card}`).length;
    expect(total).toBe(MAX_COMMENTS);
  });

  it('drops comments past the age limit on the next write', () => {
    const clock = { now: NOW };
    const open = loadSqliteOpener();
    const store = openFeedStore(open(':memory:'), { now: () => clock.now });
    store.appendComments('ses_one', [comment()]);
    expect(store.readComments('ses_one')).toHaveLength(1);

    clock.now = NOW + MAX_COMMENT_AGE_MS + 1_000;
    store.appendComments('ses_two', [comment({ id: 'cmt-fresh', at: clock.now })]);
    expect(store.readComments('ses_one')).toEqual([]);
    expect(store.readComments('ses_two')).toHaveLength(1);
  });

  it('keeps comments across a reopen', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-store-'));
    const first = createFeedStore({ dataDir, now: () => NOW });
    first.appendComments('ses_one', [comment()]);
    first.close();

    const reopened = createFeedStore({ dataDir, now: () => NOW });
    expect(reopened.readComments('ses_one')).toHaveLength(1);
    reopened.close();
  });
});

describe('createFeedStore', () => {
  it('keeps cards and posts across a reopen', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feed-store-'));
    const first = createFeedStore({ dataDir });
    first.syncCards([{ ...goalCard(), legacyPosts: [legacy()] }]);
    first.appendPost('ses_one', post({ id: 'post-b', text: 'Second', parentId: 'post-a' }));
    first.close();

    const reopened = createFeedStore({ dataDir });
    const stored = reopened.readCards(['ses_one']).get('ses_one');
    expect(stored.card).toEqual(goalCard());
    expect(stored.posts.map((item) => item.id)).toEqual(['post-a', 'post-b']);
    reopened.close();
  });

  it('adds the newer card columns to a database written by the earlier build', () => {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is required for feed store tests');
    const db = open(':memory:');
    db.exec(`
      CREATE TABLE feed_cards (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_goal_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        directory_label TEXT NOT NULL DEFAULT '',
        goal_status TEXT,
        objective_excerpt TEXT NOT NULL DEFAULT '',
        source_updated_at INTEGER NOT NULL DEFAULT 0,
        source_idle_at INTEGER NOT NULL DEFAULT 0,
        goal_updated_at INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        legacy_import_done INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO feed_cards (id, kind, source_session_id, title, created_at, updated_at)
      VALUES ('ses_old', 'session', 'ses_old', 'Older card', 1, 1);
      CREATE TABLE feed_posts (
        seq INTEGER PRIMARY KEY,
        card_id TEXT NOT NULL,
        id TEXT NOT NULL,
        text TEXT NOT NULL,
        generated_at INTEGER NOT NULL,
        parent_id TEXT,
        source_idle_at INTEGER NOT NULL DEFAULT 0,
        source_goal_id TEXT,
        goal_updated_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(card_id, id)
      );
    `);

    const store = openFeedStore(db, { now: () => NOW });
    const stored = store.readCards(['ses_old']).get('ses_old');
    expect(stored.card.title).toBe('Older card');
    expect(stored.card.sessionTitle).toBe('');
    expect(stored.card.body).toBe('');
    expect(stored.card.issue).toBeNull();
    expect(stored.commentCount).toBe(0);
    // The sweep read the legacy kind into the attachments.
    expect(stored.card.work).toBe(true);
    expect(stored.card.askable).toBe(true);
    expect(stored.card.labelKey).toBeNull();
  });

  it('migrates the old activity summary column into summary keys', () => {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is required for feed store tests');
    const db = open(':memory:');
    db.exec(`
      CREATE TABLE feed_model_calls (
        seq INTEGER PRIMARY KEY,
        group_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        card_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        comment_id TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        provider_id TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        model_source TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        error_code TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        input_truncated INTEGER NOT NULL DEFAULT 0,
        request_text TEXT NOT NULL DEFAULT '',
        response_text TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE feed_model_call_groups (
        group_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL
      );
      INSERT INTO feed_model_call_groups (group_id, summary) VALUES
        ('cmt-ideas', 'generated ideas.'),
        ('cmt-update', 'updated the card.');
      INSERT INTO feed_model_calls (seq, group_id, kind, status, started_at) VALUES
        (1, 'cmt-ideas', 'ideas', 'ok', 2),
        (2, 'cmt-update', 'update', 'ok', 1);
    `);

    const store = openFeedStore(db, { now: () => NOW });
    const columns = db.all('PRAGMA table_info(feed_model_call_groups)').map((row) => row.name);
    expect(columns).toContain('summary_key');
    expect(columns).not.toContain('summary');

    const groups = store.readModelCalls().groups;
    expect(groups.find((group) => group.groupId === 'cmt-ideas').summaryKey).toBe('feed.activity.summary.ideas.success');
    expect(groups.find((group) => group.groupId === 'cmt-update').summaryKey).toBe('feed.activity.summary.update.success');
  });

  it('reads a kind-stamped database into attachments', () => {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is required for feed store tests');
    const db = open(':memory:');
    // A pre-removal schema with kind-stamped cards and dismissal state.
    db.exec(`
      CREATE TABLE feed_cards (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        dismissible INTEGER NOT NULL DEFAULT 0,
        source_session_id TEXT NOT NULL,
        source_session_ids TEXT NOT NULL DEFAULT '',
        source_goal_id TEXT,
        session_title TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        directory_label TEXT NOT NULL DEFAULT '',
        goal_status TEXT,
        objective_excerpt TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        answer_comment TEXT NOT NULL DEFAULT '',
        issue_identifier TEXT NOT NULL DEFAULT '',
        issue_title TEXT NOT NULL DEFAULT '',
        issue_url TEXT NOT NULL DEFAULT '',
        form_id TEXT NOT NULL DEFAULT '',
        fingerprint TEXT NOT NULL DEFAULT '',
        source_updated_at INTEGER NOT NULL DEFAULT 0,
        source_idle_at INTEGER NOT NULL DEFAULT 0,
        goal_updated_at INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        legacy_import_done INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE feed_posts (
        seq INTEGER PRIMARY KEY,
        card_id TEXT NOT NULL,
        id TEXT NOT NULL,
        text TEXT NOT NULL,
        generated_at INTEGER NOT NULL,
        parent_id TEXT,
        source_idle_at INTEGER NOT NULL DEFAULT 0,
        source_goal_id TEXT,
        goal_updated_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(card_id, id)
      );
      CREATE TABLE feed_comments (
        seq INTEGER PRIMARY KEY,
        card_id TEXT NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        outcome TEXT,
        target_session_id TEXT,
        message_id TEXT,
        answer_id TEXT,
        UNIQUE(card_id, id)
      );
    `);
    for (const row of [
      { id: 'ses_one', kind: 'goal' },
      { id: 'idea_abc', kind: 'idea' },
      { id: 'delegated_abc', kind: 'delegated' },
      { id: 'answer_abc', kind: 'answer' },
    ]) {
      db.run(
        `INSERT INTO feed_cards (id, kind, source_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [row.id, row.kind, row.id, 1, 1],
      );
    }

    const store = openFeedStore(db, { now: () => NOW });
    expect(db.all('PRAGMA table_info(feed_cards)').some((row) => row.name === 'dismissible')).toBe(false);
    const cards = store.readCards(['ses_one', 'idea_abc', 'delegated_abc', 'answer_abc']);
    expect(cards.get('ses_one').card).toMatchObject({ work: true, askable: true, labelKey: null });
    expect(cards.get('idea_abc').card).toMatchObject({ work: false, askable: true, labelKey: 'feed.idea.kicker' });
    expect(cards.get('delegated_abc').card).toMatchObject({ work: false, askable: false, labelKey: 'feed.delegated.kicker' });
    expect(cards.get('answer_abc').card).toMatchObject({ work: false, askable: true, replyTo: 'answer_abc', labelKey: 'feed.answer.kicker' });

    // The next write leaves the kind empty, so the sweep never touches the row again.
    store.syncCards([card({ id: 'ses_new', sourceSessionId: 'ses_new' })]);
    expect(store.readCards(['ses_new']).get('ses_new').card.work).toBe(true);
    const reOpened = openFeedStore(db, { now: () => NOW });
    expect(reOpened.readCards(['ses_new']).get('ses_new').card.work).toBe(true);
    reOpened.close();
  });
});

describe('model call trace', () => {
  const call = (overrides = {}) => ({
    groupId: 'cmt-1',
    kind: 'intent',
    cardId: 'ses_one',
    sessionId: 'ses_one',
    commentId: 'cmt-1',
    label: 'Ship the feed',
    startedAt: NOW,
    durationMs: 12,
    providerID: 'p',
    modelID: 'm',
    source: 'default',
    status: 'ok',
    requestText: 'the whole prompt',
    responseText: '{"action":"answer"}',
    ...overrides,
  });

  it('keeps the exact request and reply, newest first, and groups them', () => {
    const store = openMemoryStore();
    store.appendModelCall(call({ groupId: 'cmt-1', startedAt: NOW - 2, requestText: 'first' }));
    store.appendModelCall(call({ groupId: 'cmt-2', kind: 'answer', commentId: 'cmt-2', startedAt: NOW - 1, requestText: 'second' }));

    const page = store.readModelCalls();
    expect(page.groups.map((row) => row.groupId)).toEqual(['cmt-2', 'cmt-1']);
    expect(page.groups[0]).toMatchObject({
      kinds: ['answer'],
      status: 'ok',
      durationMs: 12,
      summaryKey: 'feed.activity.summary.answer.success',
    });
    expect(page.nextCursor).toBeNull();

    const group = store.readModelCallGroup('cmt-1');
    expect(group).toHaveLength(1);
    expect(group[0]).toMatchObject({ requestText: 'first', responseText: '{"action":"answer"}' });
    expect(store.readModelCallGroupSummaryKey('cmt-1')).toBe('feed.activity.summary.intent.success');
  });

  it('reads the comment and reply behind an activity group', () => {
    const store = openMemoryStore();
    store.appendModelCall(call({ groupId: 'cmt-linked', cardId: 'ses_one' }));
    store.appendComments('ses_one', [
      { id: 'cmt-linked', role: 'user', text: 'Can you check the feed?', at: NOW, answerId: 'answer-1' },
      { id: 'reply-1', role: 'assistant', text: 'Yes, the feed is fine.', at: NOW + 1, answerId: 'answer-1' },
    ]);
    store.appendModelCall(call({ groupId: 'cmt-adjacent', cardId: 'ses_two', startedAt: NOW + 10 }));
    store.appendComments('ses_two', [
      { id: 'cmt-adjacent', role: 'user', text: 'What about **the timeline**?', at: NOW + 10 },
      { id: 'reply-2', role: 'assistant', text: 'See [this card](ses_one).', at: NOW + 11 },
    ]);

    const byId = new Map(store.readModelCalls().groups.map((group) => [group.groupId, group]));
    expect(byId.get('cmt-linked')).toMatchObject({
      subject: 'Can you check the feed?',
      detail: 'Yes, the feed is fine.',
    });
    expect(byId.get('cmt-adjacent')).toMatchObject({
      subject: 'What about the timeline?',
      detail: 'See this card.',
    });
    expect(store.readActivityContext('cmt-linked')).toEqual({
      subject: 'Can you check the feed?',
      detail: 'Yes, the feed is fine.',
    });
    expect(store.readActivityContext('missing')).toEqual({ subject: '', detail: '' });
  });

  it('stores one summary per processing and backfills older trace groups', () => {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is required for feed store tests');
    const db = open(':memory:');
    const store = openFeedStore(db, { now: () => NOW });
    store.appendModelCall(call({ groupId: 'cmt-paired', kind: 'intent' }));
    store.appendModelCall(call({ groupId: 'cmt-paired', kind: 'answer' }));

    const [group] = store.readModelCalls().groups;
    expect(group).toMatchObject({
      groupId: 'cmt-paired',
      summaryKey: 'feed.activity.summary.commentAnswered',
      kinds: ['intent', 'answer'],
      callCount: 2,
    });

    db.run(
      'UPDATE feed_model_call_groups SET summary_key = ? WHERE group_id = ?',
      ['feed.activity.summary.commentAnswerFailed', 'cmt-paired'],
    );
    const reopened = openFeedStore(db, { now: () => NOW });
    expect(reopened.readModelCallGroupSummaryKey('cmt-paired')).toBe('feed.activity.summary.commentAnswerFailed');

    db.run('DELETE FROM feed_model_call_groups WHERE group_id = ?', ['cmt-paired']);
    const migrated = openFeedStore(db, { now: () => NOW });
    expect(migrated.readModelCallGroupSummaryKey('cmt-paired')).toBe('feed.activity.summary.commentAnswered');
    migrated.close();
  });

  it('pages and filters by call family', () => {
    const store = openMemoryStore();
    store.appendModelCall(call({ groupId: 'a', startedAt: NOW - 2 }));
    store.appendModelCall(call({ groupId: 'b', kind: 'answer', cardId: 'ses_two', startedAt: NOW - 1 }));
    store.appendModelCall(call({ groupId: 'c', kind: 'update', startedAt: NOW }));

    const first = store.readModelCalls({ limit: 2 });
    expect(first.groups.map((row) => row.groupId)).toEqual(['c', 'b']);
    expect(first.nextCursor).toBe(String(first.groups[1].id));

    const second = store.readModelCalls({ limit: 2, before: first.nextCursor });
    expect(second.groups.map((row) => row.groupId)).toEqual(['a']);
    expect(second.nextCursor).toBeNull();

    const answers = store.readModelCalls({ kinds: ['answer', 'update'] });
    expect(answers.groups.map((row) => row.groupId)).toEqual(['c', 'b']);

    const oneCard = store.readModelCalls({ cardId: 'ses_one' });
    expect(oneCard.groups.map((row) => row.groupId)).toEqual(['c', 'a']);
    expect(store.readModelCalls({ cardId: 'ses_two' }).groups.map((row) => row.groupId)).toEqual(['b']);
  });

  it('drops calls past the age limit and then past the overall cap', () => {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is required for feed store tests');
    const db = open(':memory:');
    const clock = { now: NOW };
    const store = openFeedStore(db, { now: () => clock.now });

    store.appendModelCall(call({ startedAt: NOW - MAX_MODEL_CALL_AGE_MS - 1, requestText: 'too old' }));
    expect(db.get('SELECT COUNT(*) AS count FROM feed_model_calls').count).toBe(0);

    for (let index = 0; index < MAX_MODEL_CALLS + 5; index += 1) {
      store.appendModelCall(call({ groupId: `g${index}`, startedAt: NOW + index }));
    }
    expect(db.get('SELECT COUNT(*) AS count FROM feed_model_calls').count).toBe(MAX_MODEL_CALLS);
    expect(store.readModelCalls({ limit: 1 }).groups[0].groupId).toBe(`g${MAX_MODEL_CALLS + 4}`);
    store.close();
  });

  it('clears every call and reports how many left', () => {
    const store = openMemoryStore();
    store.appendModelCall(call());
    store.appendModelCall(call({ groupId: 'cmt-2' }));
    expect(store.clearModelCalls()).toBe(2);
    expect(store.readModelCalls().groups).toEqual([]);
    expect(store.clearModelCalls()).toBe(0);
  });

  it('clears one card without touching another', () => {
    const store = openMemoryStore();
    store.appendModelCall(call({ groupId: 'cmt-1' }));
    store.appendModelCall(call({ groupId: 'cmt-2' }));
    store.appendModelCall(call({ groupId: 'cmt-3', cardId: 'ses_two' }));

    expect(store.clearModelCalls('ses_one')).toBe(2);
    expect(store.readModelCalls().groups.map((row) => row.groupId)).toEqual(['cmt-3']);
    expect(store.readModelCallGroupSummaryKey('cmt-1')).toBe('');
    expect(store.readModelCallGroupSummaryKey('cmt-3')).toBe('feed.activity.summary.intent.success');

    expect(store.clearModelCalls()).toBe(1);
    expect(store.readModelCalls().groups).toEqual([]);
  });
});
