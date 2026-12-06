// The feed's own store. A card is a record here before it is a wire shape: the
// session list is an input to reconciliation, not the thing the surface reads.
// Posts and the comment log live beside the card, so neither one is written
// into OpenCode session metadata.

import path from 'node:path';

import { asNonEmptyString, isPlainObject, isString } from './guards.js';
import { loadSqliteOpener } from './sqlite.js';
import { normalizeSelection } from './selection.js';

import { MAX_STORED_POSTS } from './compose.js';
import { summarizeModelCallGroup } from './activity-summary.js';

const FILE_NAME = 'feed.sqlite';

/** Comments kept per card; older ones drop as new ones arrive. */
export const MAX_CARD_COMMENTS = 60;
/** Comments kept across the whole feed, so retired cards cannot pile up rows. */
export const MAX_COMMENTS = 400;
export const MAX_COMMENT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Calls kept across the whole feed, so the diagnostic log cannot grow without bound. */
export const MAX_MODEL_CALLS = 500;
export const MAX_MODEL_CALL_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** How much of a comment or reply the activity card shows before expanding. */
const MAX_ACTIVITY_EXCERPT_CHARS = 160;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS feed_cards (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT '',
    work INTEGER NOT NULL DEFAULT 0,
    label_key TEXT NOT NULL DEFAULT '',
    askable INTEGER NOT NULL DEFAULT 0,
    reply_to TEXT NOT NULL DEFAULT '',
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
    selection_json TEXT NOT NULL DEFAULT '',
    video_object_path TEXT NOT NULL DEFAULT '',
    video_poster_path TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL DEFAULT 0,
    source_updated_at INTEGER NOT NULL DEFAULT 0,
    source_idle_at INTEGER NOT NULL DEFAULT 0,
    goal_updated_at INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    legacy_import_done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feed_posts (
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

  CREATE INDEX IF NOT EXISTS feed_posts_card ON feed_posts(card_id, seq);
  CREATE INDEX IF NOT EXISTS feed_cards_source ON feed_cards(source_session_id);

  CREATE TABLE IF NOT EXISTS feed_comments (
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

  CREATE INDEX IF NOT EXISTS feed_comments_card ON feed_comments(card_id, seq);
  CREATE INDEX IF NOT EXISTS feed_comments_answer ON feed_comments(answer_id);

  CREATE TABLE IF NOT EXISTS feed_model_calls (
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

  CREATE INDEX IF NOT EXISTS feed_model_calls_group ON feed_model_calls(group_id, seq);
  CREATE INDEX IF NOT EXISTS feed_model_calls_started ON feed_model_calls(started_at);

  CREATE TABLE IF NOT EXISTS feed_model_call_groups (
    group_id TEXT PRIMARY KEY,
    summary_key TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feed_card_signals (
    card_id TEXT NOT NULL,
    signal TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (card_id, signal)
  );

  CREATE INDEX IF NOT EXISTS feed_card_signals_signal_at ON feed_card_signals(signal, at);
`;

/**
 * The columns a card gained when every kind moved into this table. A database
 * written by an earlier build gets them added in place; the rows it already
 * holds stay valid.
 */
const CARD_COLUMNS = {
  work: 'INTEGER NOT NULL DEFAULT 0',
  label_key: "TEXT NOT NULL DEFAULT ''",
  askable: 'INTEGER NOT NULL DEFAULT 0',
  reply_to: "TEXT NOT NULL DEFAULT ''",
  source_session_ids: "TEXT NOT NULL DEFAULT ''",
  session_title: "TEXT NOT NULL DEFAULT ''",
  body: "TEXT NOT NULL DEFAULT ''",
  answer_comment: "TEXT NOT NULL DEFAULT ''",
  issue_identifier: "TEXT NOT NULL DEFAULT ''",
  issue_title: "TEXT NOT NULL DEFAULT ''",
  issue_url: "TEXT NOT NULL DEFAULT ''",
  form_id: "TEXT NOT NULL DEFAULT ''",
  fingerprint: "TEXT NOT NULL DEFAULT ''",
  selection_json: "TEXT NOT NULL DEFAULT ''",
  video_object_path: "TEXT NOT NULL DEFAULT ''",
  video_poster_path: "TEXT NOT NULL DEFAULT ''",
  preview_json: "TEXT NOT NULL DEFAULT ''",
  created_at_ms: 'INTEGER NOT NULL DEFAULT 0',
};

const ensureCardColumns = (db) => {
  const existing = new Set(db.all('PRAGMA table_info(feed_cards)').map((row) => row.name));
  for (const [name, definition] of Object.entries(CARD_COLUMNS)) {
    if (!existing.has(name)) db.run(`ALTER TABLE feed_cards ADD COLUMN ${name} ${definition}`);
  }
};

const dropDismissibleCardColumn = (db) => {
  const hasDismissible = db.all('PRAGMA table_info(feed_cards)').some((row) => row.name === 'dismissible');
  if (hasDismissible) db.exec('ALTER TABLE feed_cards DROP COLUMN dismissible');
};

/**
 * Earlier builds stored a human-readable `summary` column. Add the key column
 * so the normal backfill can derive stable keys from the calls that remain.
 */
const ensureModelCallGroupColumns = (db) => {
  const columns = new Set(db.all('PRAGMA table_info(feed_model_call_groups)').map((row) => row.name));
  if (!columns.has('summary_key')) {
    db.run("ALTER TABLE feed_model_call_groups ADD COLUMN summary_key TEXT NOT NULL DEFAULT ''");
  }
  return columns.has('summary');
};

/** Keep the old text as a fallback, then retire the column that held it. */
const retireLegacyModelCallGroupSummaries = (db) => {
  db.run('UPDATE feed_model_call_groups SET summary_key = summary WHERE summary IS NOT NULL');
  db.exec('ALTER TABLE feed_model_call_groups DROP COLUMN summary');
};

const backfillModelCallGroupSummaries = (db, { all = false } = {}) => {
  const where = all ? '' : "WHERE groups.group_id IS NULL OR groups.summary_key = ''";
  const rows = db.all(
    `SELECT calls.group_id, calls.kind, calls.status, calls.error_code
     FROM feed_model_calls calls
     LEFT JOIN feed_model_call_groups groups USING (group_id)
     ${where}
     ORDER BY calls.seq`,
  );
  const groups = new Map();
  for (const row of rows) {
    const calls = groups.get(row.group_id) ?? [];
    calls.push({ kind: row.kind, status: row.status, errorCode: row.error_code });
    groups.set(row.group_id, calls);
  }
  db.transaction(() => {
    for (const [groupId, calls] of groups) {
      db.run(
        `INSERT INTO feed_model_call_groups (group_id, summary_key) VALUES (?, ?)
         ON CONFLICT(group_id) DO UPDATE SET summary_key = excluded.summary_key`,
        [groupId, summarizeModelCallGroup(calls)],
      );
    }
  });
};

/**
 * Rows written while the feed still stamped a kind carry their attachments
 * implicitly. One sweep reads the kind into the attachments; cards written
 * since carry their own and leave the kind empty, so they never match.
 */
const backfillLegacyKinds = (db) => {
  db.run(`
    UPDATE feed_cards SET
      work = CASE kind WHEN 'goal' THEN 1 WHEN 'session' THEN 1 ELSE 0 END,
      label_key = CASE kind
        WHEN 'idea' THEN 'feed.idea.kicker'
        WHEN 'question' THEN 'feed.question.kicker'
        WHEN 'answer' THEN 'feed.answer.kicker'
        WHEN 'delegated' THEN 'feed.delegated.kicker'
        ELSE '' END,
      askable = CASE WHEN kind IN ('goal', 'session', 'idea', 'question', 'answer') THEN 1 ELSE 0 END,
      reply_to = CASE kind WHEN 'answer' THEN source_session_id ELSE '' END
    WHERE kind != ''
  `);
};

const toTimestamp = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
};

const toText = (value) => (isString(value) ? value : '');

/** A one-line excerpt for an activity card, without Markdown link decoration. */
const activityExcerpt = (value) => {
  const text = toText(value)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_ACTIVITY_EXCERPT_CHARS
    ? `${text.slice(0, MAX_ACTIVITY_EXCERPT_CHARS - 1).trimEnd()}…`
    : text;
};

const postFromRow = (row) => ({
  id: row.id,
  text: row.text,
  generatedAt: toTimestamp(row.generated_at),
  parentId: row.parent_id ?? null,
  sourceIdleAt: toTimestamp(row.source_idle_at),
  sourceGoalId: row.source_goal_id ?? null,
  goalUpdatedAt: toTimestamp(row.goal_updated_at),
});

/** The weak session references a card carries, oldest first. */
const parseSources = (value) => {
  if (!isString(value) || !value) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  const sources = [];
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (!isPlainObject(entry)) continue;
    const id = asNonEmptyString(entry.id);
    if (!id) continue;
    sources.push({ id, title: isString(entry.title) ? entry.title : '' });
  }
  return sources;
};

const parseSelection = (value) => {
  if (!value) return null;
  try {
    return normalizeSelection(JSON.parse(value));
  } catch {
    return null;
  }
};

const parsePreview = (value) => {
  if (!value) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const url = asNonEmptyString(parsed.url);
  if (!url) return null;
  let safeUrl = '';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') safeUrl = u.toString();
  } catch {
    return null;
  }
  if (!safeUrl) return null;
  const preview = { url: safeUrl };
  const provider = asNonEmptyString(parsed.provider);
  if (provider) preview.provider = provider;
  const branch = asNonEmptyString(parsed.branch);
  if (branch) preview.branch = branch;
  const commitSha = asNonEmptyString(parsed.commitSha);
  if (commitSha) preview.commitSha = commitSha;
  const label = asNonEmptyString(parsed.label);
  if (label) preview.label = label;
  const prNumber = Number(parsed.prNumber);
  if (Number.isFinite(prNumber) && prNumber > 0) preview.prNumber = Math.trunc(prNumber);
  const expiresAt = toTimestamp(parsed.expiresAt);
  if (expiresAt > 0) preview.expiresAt = expiresAt;
  const updatedAt = toTimestamp(parsed.updatedAt);
  if (updatedAt > 0) preview.updatedAt = updatedAt;
  return preview;
};

const cardFromRow = (row) => {
  const createdAt = toTimestamp(row.created_at_ms);
  const selection = parseSelection(row.selection_json);
  const preview = parsePreview(row.preview_json);
  const card = {
    id: row.id,
    work: row.work === 1,
    labelKey: row.label_key || null,
    askable: row.askable === 1,
    replyTo: row.reply_to || '',
    sourceSessionId: row.source_session_id,
    sources: parseSources(row.source_session_ids),
    sourceGoalId: row.source_goal_id ?? null,
    sessionTitle: row.session_title,
    title: row.title,
    directoryLabel: row.directory_label,
    goalStatus: row.goal_status ?? null,
    objectiveExcerpt: row.objective_excerpt,
    body: row.body,
    answerComment: row.answer_comment,
    issue: row.issue_identifier || row.issue_title || row.issue_url
      ? { identifier: row.issue_identifier, title: row.issue_title, url: row.issue_url }
      : null,
    formId: row.form_id || null,
    fingerprint: row.fingerprint,
    sourceUpdatedAt: toTimestamp(row.source_updated_at),
    sourceIdleAt: toTimestamp(row.source_idle_at),
    goalUpdatedAt: toTimestamp(row.goal_updated_at),
  };
  if (selection) card.selection = selection;
  if (preview) card.preview = preview;
  if (createdAt > 0) card.createdAt = createdAt;
  if (row.video_object_path) {
    card.video = { objectPath: row.video_object_path, posterPath: row.video_poster_path || '' };
  }
  return card;
};

/**
 * One card, the union of the attachments its writer gave it: a session it
 * points at, optionally the session's own work, a goal, a statement, weak
 * source references, an issue, a form, the comment a reply answered. There are
 * no kinds; what a card may do is decided by what it carries, plus the flags
 * its writer stamped.
 */
const normalizeCard = (card) => {
  const id = asNonEmptyString(card?.id);
  if (!id) throw new Error('a feed card needs an id');
  const sessionId = asNonEmptyString(card?.sourceSessionId) ?? '';
  const work = card?.work === true;
  // A card that is a session's own presence in the feed has to name it.
  if (work && !sessionId) {
    throw new Error('a card that carries a session\'s work names that session');
  }
  const issue = isPlainObject(card.issue) ? card.issue : null;
  const selection = normalizeSelection(card?.selection);
  const sources = (Array.isArray(card.sources) ? card.sources : [])
    .map((entry) => {
      const sourceId = asNonEmptyString(entry?.id);
      if (!sourceId) return null;
      return { id: sourceId, title: toText(entry?.title) };
    })
    .filter(Boolean)
    .slice(0, 6);
  const preview = parsePreview(card?.preview ? JSON.stringify(card.preview) : card?.preview_json);
  const normalized = {
    id,
    work,
    labelKey: asNonEmptyString(card?.labelKey) ?? null,
    askable: card?.askable === true,
    replyTo: asNonEmptyString(card?.replyTo) ?? '',
    sourceSessionId: sessionId,
    sources,
    sourceGoalId: asNonEmptyString(card?.sourceGoalId) ?? null,
    sessionTitle: toText(card?.sessionTitle),
    title: toText(card?.title),
    directoryLabel: toText(card?.directoryLabel),
    goalStatus: asNonEmptyString(card?.goalStatus) ?? null,
    objectiveExcerpt: toText(card?.objectiveExcerpt),
    body: toText(card?.body),
    answerComment: toText(card?.answerComment),
    issue: issue
      ? {
        identifier: toText(issue.identifier),
        title: toText(issue.title),
        url: toText(issue.url),
      }
      : null,
    formId: asNonEmptyString(card?.formId) ?? null,
    fingerprint: toText(card?.fingerprint),
    createdAt: toTimestamp(card?.createdAt),
    video: isPlainObject(card?.video) && asNonEmptyString(card.video.objectPath)
      ? { objectPath: asNonEmptyString(card.video.objectPath), posterPath: asNonEmptyString(card.video.posterPath) ?? '' }
      : null,
    sourceUpdatedAt: toTimestamp(card.sourceUpdatedAt),
    sourceIdleAt: toTimestamp(card.sourceIdleAt),
    goalUpdatedAt: toTimestamp(card.goalUpdatedAt),
  };
  if (selection) normalized.selection = selection;
  if (preview) normalized.preview = preview;
  return normalized;
};

const normalizePost = (post) => {
  const id = asNonEmptyString(post?.id);
  const text = asNonEmptyString(post?.text);
  const generatedAt = toTimestamp(post?.generatedAt);
  if (!id || !text || !generatedAt) return null;
  return {
    id,
    text,
    generatedAt,
    parentId: asNonEmptyString(post?.parentId) ?? null,
    sourceIdleAt: toTimestamp(post?.sourceIdleAt),
    sourceGoalId: asNonEmptyString(post?.sourceGoalId) ?? null,
    goalUpdatedAt: toTimestamp(post?.goalUpdatedAt),
  };
};

const COMMENT_ROLES = new Set(['user', 'assistant']);
const COMMENT_OUTCOMES = new Set(['asked', 'answered']);
const MODEL_CALL_STATUSES = new Set(['ok', 'error']);
const MAX_MODEL_CALL_LABEL_CHARS = 200;
const MAX_MODEL_CALL_ERROR_CHARS = 2_000;

const commentFromRow = (row) => ({
  id: row.id,
  cardId: row.card_id,
  role: row.role,
  text: row.text,
  at: toTimestamp(row.at),
  outcome: row.outcome ?? null,
  targetSessionId: row.target_session_id ?? null,
  messageId: row.message_id ?? null,
  answerId: row.answer_id ?? null,
});

/**
 * One comment on one card. `outcome` says what the feed did with a user
 * comment: `asked` names the session it ran in and the transcript message it
 * became, `answered` names the stored reply. An assistant row is the reply
 * itself and carries no outcome.
 */
const normalizeComment = (comment) => {
  if (!isPlainObject(comment)) return null;
  const id = asNonEmptyString(comment.id);
  const role = asNonEmptyString(comment.role);
  const text = asNonEmptyString(comment.text);
  const at = toTimestamp(comment.at);
  if (!id || !COMMENT_ROLES.has(role) || !text || !at) return null;
  const outcome = asNonEmptyString(comment.outcome);
  return {
    id,
    role,
    text,
    at,
    outcome: outcome && COMMENT_OUTCOMES.has(outcome) ? outcome : null,
    targetSessionId: asNonEmptyString(comment.targetSessionId) ?? null,
    messageId: asNonEmptyString(comment.messageId) ?? null,
    answerId: asNonEmptyString(comment.answerId) ?? null,
  };
};

const placeholders = (count) => Array.from({ length: count }, () => '?').join(', ');

/**
 * One small-model call the feed made. The request and the response are the
 * whole text, not a preview: this row exists so a surprising reply can be read
 * back. `status` is `ok` or `error`; anything else is treated as a failure.
 */
const normalizeModelCall = (call) => {
  if (!isPlainObject(call)) throw new Error('a feed model call needs a group and a kind');
  const groupId = asNonEmptyString(call.groupId);
  const kind = asNonEmptyString(call.kind);
  const startedAt = toTimestamp(call.startedAt);
  if (!groupId || !kind || !startedAt) {
    throw new Error('a feed model call needs a group, a kind, and a start time');
  }
  return {
    groupId,
    kind,
    cardId: asNonEmptyString(call.cardId) ?? '',
    sessionId: asNonEmptyString(call.sessionId) ?? '',
    commentId: asNonEmptyString(call.commentId) ?? '',
    label: toText(call.label).slice(0, MAX_MODEL_CALL_LABEL_CHARS),
    startedAt,
    durationMs: Math.max(0, Math.trunc(Number(call.durationMs) || 0)),
    providerID: asNonEmptyString(call.providerID) ?? '',
    modelID: asNonEmptyString(call.modelID) ?? '',
    source: asNonEmptyString(call.source) ?? '',
    status: MODEL_CALL_STATUSES.has(call.status) ? call.status : 'error',
    errorCode: asNonEmptyString(call.errorCode) ?? '',
    errorMessage: toText(call.errorMessage).slice(0, MAX_MODEL_CALL_ERROR_CHARS),
    inputTruncated: call.inputTruncated === true,
    requestText: toText(call.requestText),
    responseText: toText(call.responseText),
  };
};

const modelCallSummaryFromRow = (row) => ({
  id: row.seq,
  groupId: row.group_id,
  kind: row.kind,
  cardId: row.card_id,
  sessionId: row.session_id,
  commentId: row.comment_id,
  label: row.label,
  startedAt: toTimestamp(row.started_at),
  durationMs: Math.max(0, Math.trunc(Number(row.duration_ms) || 0)),
  providerID: row.provider_id,
  modelID: row.model_id,
  source: row.model_source,
  status: row.status === 'ok' ? 'ok' : 'error',
  errorCode: row.error_code,
  inputTruncated: row.input_truncated === 1,
});

const modelCallFromRow = (row) => ({
  ...modelCallSummaryFromRow(row),
  errorMessage: row.error_message,
  requestText: row.request_text,
  responseText: row.response_text,
});

const MODEL_CALL_SUMMARY_COLUMNS = `seq, group_id, kind, card_id, session_id, comment_id, label,
  started_at, duration_ms, provider_id, model_id, model_source, status, error_code, input_truncated`;
const MODEL_CALL_COLUMNS = `${MODEL_CALL_SUMMARY_COLUMNS}, error_message, request_text, response_text`;

/**
 * Owns the feed's SQLite file. Every method is synchronous: the connection is
 * a runtime builtin, and a reconcile that touches a card and its posts has to
 * be one transaction. A failed write throws; the runtime decides whether the
 * caller can continue without it.
 */
export const openFeedStore = (db, { now = () => Date.now() } = {}) => {
  db.exec(SCHEMA);
  ensureCardColumns(db);
  dropDismissibleCardColumn(db);
  const hasLegacySummary = ensureModelCallGroupColumns(db);
  if (hasLegacySummary) retireLegacyModelCallGroupSummaries(db);
  backfillLegacyKinds(db);
  backfillModelCallGroupSummaries(db, { all: hasLegacySummary });

  const trimPosts = (cardId) => {
    db.run(
      `DELETE FROM feed_posts
       WHERE card_id = ?
         AND seq NOT IN (
           SELECT seq FROM feed_posts WHERE card_id = ? ORDER BY seq DESC LIMIT ?
         )`,
      [cardId, cardId, MAX_STORED_POSTS],
    );
  };

  const insertPost = (cardId, post) => {
    db.run(
      `INSERT OR IGNORE INTO feed_posts
        (card_id, id, text, generated_at, parent_id, source_idle_at, source_goal_id, goal_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cardId,
        post.id,
        post.text,
        post.generatedAt,
        post.parentId,
        post.sourceIdleAt,
        post.sourceGoalId,
        post.goalUpdatedAt,
      ],
    );
  };

  const writeCardRow = (card) => {
    const timestamp = now();
    db.run(
      `INSERT INTO feed_cards
        (id, kind, work, label_key, askable, reply_to,
         source_session_id, source_session_ids, source_goal_id, session_title, title, directory_label,
         goal_status, objective_excerpt, body, answer_comment, issue_identifier, issue_title,
         issue_url, form_id, fingerprint, selection_json, video_object_path, video_poster_path, preview_json, created_at_ms,
         source_updated_at, source_idle_at, goal_updated_at,
         hidden, legacy_import_done, created_at, updated_at)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = '',
         work = excluded.work,
         label_key = excluded.label_key,
         askable = excluded.askable,
         reply_to = excluded.reply_to,
         source_session_id = excluded.source_session_id,
         source_session_ids = excluded.source_session_ids,
         source_goal_id = excluded.source_goal_id,
         session_title = excluded.session_title,
         title = excluded.title,
         directory_label = excluded.directory_label,
         goal_status = excluded.goal_status,
         objective_excerpt = excluded.objective_excerpt,
         body = excluded.body,
         answer_comment = excluded.answer_comment,
         issue_identifier = excluded.issue_identifier,
         issue_title = excluded.issue_title,
         issue_url = excluded.issue_url,
         form_id = excluded.form_id,
         fingerprint = excluded.fingerprint,
         selection_json = excluded.selection_json,
         video_object_path = excluded.video_object_path,
         video_poster_path = excluded.video_poster_path,
         preview_json = excluded.preview_json,
         created_at_ms = excluded.created_at_ms,
         source_updated_at = excluded.source_updated_at,
         source_idle_at = excluded.source_idle_at,
         goal_updated_at = excluded.goal_updated_at,
         hidden = 0,
         legacy_import_done = 1,
         updated_at = excluded.updated_at`,
      [
        card.id,
        card.work ? 1 : 0,
        card.labelKey ?? '',
        card.askable ? 1 : 0,
        card.replyTo,
        card.sourceSessionId,
        JSON.stringify(card.sources ?? []),
        card.sourceGoalId,
        card.sessionTitle,
        card.title,
        card.directoryLabel,
        card.goalStatus,
        card.objectiveExcerpt,
        card.body,
        card.answerComment,
        card.issue?.identifier ?? '',
        card.issue?.title ?? '',
        card.issue?.url ?? '',
        card.formId ?? '',
        card.fingerprint,
        card.selection ? JSON.stringify(card.selection) : '',
        card.video?.objectPath ?? '',
        card.video?.posterPath ?? '',
        card.preview ? JSON.stringify(card.preview) : '',
        card.createdAt,
        card.sourceUpdatedAt,
        card.sourceIdleAt,
        card.goalUpdatedAt,
        timestamp,
        timestamp,
      ],
    );
  };

  const readImportedCardIds = () => {
    const rows = db.all('SELECT id FROM feed_cards WHERE legacy_import_done = 1');
    return new Set(rows.map((row) => row.id));
  };

  const isImported = (cardId) => {
    const row = db.get('SELECT legacy_import_done FROM feed_cards WHERE id = ?', [cardId]);
    return row?.legacy_import_done === 1;
  };

  /**
   * Write the current card snapshots. `hideMissing` is for a full feed pass:
   * anything the composition no longer contains leaves the surface, while its
   * posts stay here for the day it comes back. Single-card writes are for
   * generation and comment reads and must not hide the rest of the feed.
   *
   * Legacy metadata posts are imported only for a card the store has not
   * imported yet, so a later write cannot resurrect a post the store trimmed.
   */
  const syncCards = (cards, { hideMissing = false } = {}) => {
    const inputs = (Array.isArray(cards) ? cards : []).map((card) => ({
      card: normalizeCard(card),
      legacyPosts: Array.isArray(card?.legacyPosts)
        ? card.legacyPosts.map(normalizePost).filter(Boolean)
        : [],
    }));

    db.transaction(() => {
      if (hideMissing) {
        if (inputs.length === 0) {
          db.run("UPDATE feed_cards SET hidden = 1 WHERE hidden = 0 AND preview_json = ''");
        } else {
          db.run(
            `UPDATE feed_cards SET hidden = 1
             WHERE hidden = 0 AND preview_json = '' AND id NOT IN (${placeholders(inputs.length)})`,
            inputs.map(({ card }) => card.id),
          );
        }
      }

      for (const { card, legacyPosts } of inputs) {
        const imported = isImported(card.id);
        writeCardRow(card);
        if (imported || !card.work || legacyPosts.length === 0) continue;
        for (const post of legacyPosts) insertPost(card.id, post);
        trimPosts(card.id);
      }
    });
  };

  const readPosts = (cardId) => {
    const rows = db.all(
      `SELECT id, text, generated_at, parent_id, source_idle_at, source_goal_id, goal_updated_at
       FROM feed_posts WHERE card_id = ? ORDER BY seq`,
      [cardId],
    );
    return rows.map(postFromRow);
  };

  const readCards = (ids) => {
    const wanted = (Array.isArray(ids) ? ids : []).filter((id) => asNonEmptyString(id));
    if (wanted.length === 0) return new Map();
    const marks = placeholders(wanted.length);
    const cardRows = db.all(
      `SELECT id, work, label_key, askable, reply_to,
              source_session_id, source_session_ids, source_goal_id, session_title, title, directory_label,
              goal_status, objective_excerpt, body, answer_comment, issue_identifier, issue_title,
              issue_url, form_id, fingerprint, selection_json, video_object_path, video_poster_path, preview_json, created_at_ms,
              source_updated_at, source_idle_at, goal_updated_at
       FROM feed_cards WHERE hidden = 0 AND id IN (${marks})`,
      wanted,
    );
    const postRows = db.all(
      `SELECT card_id, id, text, generated_at, parent_id, source_idle_at, source_goal_id, goal_updated_at
       FROM feed_posts WHERE card_id IN (${marks}) ORDER BY seq`,
      wanted,
    );
    const commentRows = db.all(
      `SELECT card_id, COUNT(*) AS count FROM feed_comments WHERE card_id IN (${marks}) GROUP BY card_id`,
      wanted,
    );
    const signalRows = db.all(
      `SELECT card_id, signal FROM feed_card_signals WHERE card_id IN (${marks})`,
      wanted,
    );
    const result = new Map();
    for (const row of cardRows) {
      result.set(row.id, { card: cardFromRow(row), posts: [], commentCount: 0, liked: false });
    }
    for (const row of postRows) result.get(row.card_id)?.posts.push(postFromRow(row));
    for (const row of commentRows) {
      const entry = result.get(row.card_id);
      if (entry) entry.commentCount = Number(row.count) || 0;
    }
    for (const row of signalRows) {
      const entry = result.get(row.card_id);
      if (entry && row.signal === 'like') entry.liked = true;
    }
    return result;
  };

  const appendPost = (cardId, rawPost) => {
    const post = normalizePost(rawPost);
    if (!post) throw new Error('a feed post needs an id, text, and a generation time');
    db.transaction(() => {
      insertPost(cardId, post);
      trimPosts(cardId);
    });
  };

  /**
   * Add comment rows to one card's thread. `id` is unique per card, so a
   * replayed write is ignored rather than doubled. The card keeps its newest
   * rows, the table keeps its newest rows overall, and rows past the age
   * limit leave wherever they sit.
   */
  const appendComments = (cardId, rawComments) => {
    const normalized = (Array.isArray(rawComments) ? rawComments : []).map(normalizeComment).filter(Boolean);
    if (normalized.length === 0) return;
    db.transaction(() => {
      for (const comment of normalized) {
        db.run(
          `INSERT OR IGNORE INTO feed_comments
            (card_id, id, role, text, at, outcome, target_session_id, message_id, answer_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            cardId,
            comment.id,
            comment.role,
            comment.text,
            comment.at,
            comment.outcome,
            comment.targetSessionId,
            comment.messageId,
            comment.answerId,
          ],
        );
      }
      db.run(
        `DELETE FROM feed_comments
         WHERE card_id = ?
           AND seq NOT IN (
             SELECT seq FROM feed_comments WHERE card_id = ? ORDER BY seq DESC LIMIT ?
           )`,
        [cardId, cardId, MAX_CARD_COMMENTS],
      );
      db.run(
        `DELETE FROM feed_comments
         WHERE seq NOT IN (SELECT seq FROM feed_comments ORDER BY seq DESC LIMIT ?)`,
        [MAX_COMMENTS],
      );
      db.run('DELETE FROM feed_comments WHERE at < ?', [now() - MAX_COMMENT_AGE_MS]);
    });
  };

  /** One card's comment thread, oldest first. */
  const readComments = (cardId) => {
    const rows = db.all(
      `SELECT card_id, id, role, text, at, outcome, target_session_id, message_id, answer_id
       FROM feed_comments WHERE card_id = ? ORDER BY at, seq`,
      [cardId],
    );
    return rows.map(commentFromRow);
  };

  const refreshModelCallGroupSummary = (groupId) => {
    const calls = db.all(
      'SELECT kind, status, error_code FROM feed_model_calls WHERE group_id = ? ORDER BY seq',
      [groupId],
    );
    if (calls.length === 0) {
      db.run('DELETE FROM feed_model_call_groups WHERE group_id = ?', [groupId]);
      return;
    }
    db.run(
      `INSERT INTO feed_model_call_groups (group_id, summary_key) VALUES (?, ?)
       ON CONFLICT(group_id) DO UPDATE SET summary_key = excluded.summary_key`,
      [groupId, summarizeModelCallGroup(calls.map((call) => ({
        kind: call.kind,
        status: call.status,
        errorCode: call.error_code,
      })))],
    );
  };

  /**
   * Keep one model call. The newest calls survive; the table drops rows past
   * the age limit and then the overall cap, so a group can be partially gone
   * after pruning. A trace is diagnostic: the caller treats a failed write as
   * lost evidence, never as a failed reply.
   */
  const appendModelCall = (rawCall) => {
    const call = normalizeModelCall(rawCall);
    db.transaction(() => {
      db.run(
        `INSERT INTO feed_model_calls
          (group_id, kind, card_id, session_id, comment_id, label, started_at, duration_ms,
           provider_id, model_id, model_source, status, error_code, error_message, input_truncated,
           request_text, response_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          call.groupId,
          call.kind,
          call.cardId,
          call.sessionId,
          call.commentId,
          call.label,
          call.startedAt,
          call.durationMs,
          call.providerID,
          call.modelID,
          call.source,
          call.status,
          call.errorCode,
          call.errorMessage,
          call.inputTruncated ? 1 : 0,
          call.requestText,
          call.responseText,
        ],
      );
      const affectedGroups = new Set([
        call.groupId,
        ...db.all(
          `SELECT DISTINCT group_id FROM feed_model_calls
           WHERE started_at < ?
              OR seq NOT IN (SELECT seq FROM feed_model_calls ORDER BY seq DESC LIMIT ?)`,
          [now() - MAX_MODEL_CALL_AGE_MS, MAX_MODEL_CALLS],
        ).map((row) => row.group_id),
      ]);
      db.run('DELETE FROM feed_model_calls WHERE started_at < ?', [now() - MAX_MODEL_CALL_AGE_MS]);
      db.run(
        `DELETE FROM feed_model_calls
         WHERE seq NOT IN (SELECT seq FROM feed_model_calls ORDER BY seq DESC LIMIT ?)`,
        [MAX_MODEL_CALLS],
      );
      for (const groupId of affectedGroups) refreshModelCallGroupSummary(groupId);
    });
  };

  /**
   * The newest processings first. `before` is the last group id on the previous
   * page; `kinds` includes a processing when any of its calls matches, and a
   * card id narrows the page to the processings recorded for that card.
   */
  const readModelCalls = ({ limit = 50, before = 0, kinds = [], cardId = '' } = {}) => {
    const cap = Math.min(Math.max(1, Math.trunc(Number(limit) || 50)), 100);
    const params = [];
    const conditions = [];
    const cursor = toTimestamp(before);
    if (cursor > 0) {
      conditions.push('activity_groups.id < ?');
      params.push(cursor);
    }
    const card = asNonEmptyString(cardId);
    if (card) {
      conditions.push('activity_groups.card_id = ?');
      params.push(card);
    }
    const filters = (Array.isArray(kinds) ? kinds : []).map(asNonEmptyString).filter(Boolean);
    if (filters.length > 0) {
      conditions.push(`EXISTS (
        SELECT 1 FROM feed_model_calls filtered
        WHERE filtered.group_id = activity_groups.group_id
          AND filtered.kind IN (${placeholders(filters.length)})
      )`);
      params.push(...filters);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db.all(
      `WITH activity_groups AS (
         SELECT group_id, MAX(seq) AS id, MIN(started_at) AS started_at,
                SUM(duration_ms) AS duration_ms, COUNT(*) AS call_count,
                MAX(NULLIF(card_id, '')) AS card_id,
                MAX(NULLIF(label, '')) AS label, GROUP_CONCAT(DISTINCT kind) AS kinds,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
                SUM(CASE WHEN status = 'error' AND error_code = 'aborted' THEN 1 ELSE 0 END) AS aborted_count
         FROM feed_model_calls GROUP BY group_id
       )
       SELECT activity_groups.*, feed_model_call_groups.summary_key,
              asked.text AS subject,
              COALESCE(
                (SELECT answered.text FROM feed_comments answered
                 WHERE answered.card_id = activity_groups.card_id
                   AND answered.role = 'assistant'
                   AND COALESCE(asked.answer_id, '') <> ''
                   AND answered.answer_id = asked.answer_id
                 LIMIT 1),
                (SELECT answered.text FROM feed_comments answered
                 WHERE answered.card_id = activity_groups.card_id
                   AND answered.role = 'assistant'
                   AND COALESCE(asked.answer_id, '') = ''
                   AND answered.at = asked.at + 1
                 LIMIT 1)
              ) AS detail
       FROM activity_groups
       JOIN feed_model_call_groups USING (group_id)
       LEFT JOIN feed_comments asked
         ON asked.card_id = activity_groups.card_id
          AND asked.id = activity_groups.group_id
          AND asked.role = 'user'
       ${where}
       ORDER BY activity_groups.id DESC LIMIT ?`,
      [...params, cap + 1],
    );
    const groups = rows.slice(0, cap).map((row) => ({
      id: Number(row.id),
      groupId: row.group_id,
      summaryKey: row.summary_key,
      kinds: String(row.kinds ?? '').split(',').filter(Boolean),
      label: row.label ?? '',
      subject: activityExcerpt(row.subject),
      detail: activityExcerpt(row.detail),
      startedAt: toTimestamp(row.started_at),
      durationMs: Math.max(0, Math.trunc(Number(row.duration_ms) || 0)),
      callCount: Math.max(0, Math.trunc(Number(row.call_count) || 0)),
      status: Number(row.error_count) > 0 ? 'error' : 'ok',
      errorCode: Number(row.error_count) > 0 && Number(row.error_count) === Number(row.aborted_count)
        ? 'aborted'
        : '',
    }));
    return {
      groups,
      nextCursor: rows.length > cap && groups.length > 0 ? String(groups[groups.length - 1].id) : null,
    };
  };

  /** Every call of one processing, oldest first, with the full prompt and reply. */
  const readModelCallGroup = (groupId) => {
    const rows = db.all(
      `SELECT ${MODEL_CALL_COLUMNS} FROM feed_model_calls WHERE group_id = ? ORDER BY seq`,
      [groupId],
    );
    return rows.map(modelCallFromRow);
  };

  const readModelCallGroupSummaryKey = (groupId) => db.get(
    'SELECT summary_key FROM feed_model_call_groups WHERE group_id = ?',
    [groupId],
  )?.summary_key ?? '';

  /**
   * The exchange behind a comment processing. A work-card reply is linked by
   * `answer_id`; card and detached replies sit one millisecond after the user
   * row. Both fall back to empty when comments have been pruned.
   */
  const readActivityContext = (groupId) => {
    const call = db.get('SELECT card_id FROM feed_model_calls WHERE group_id = ? LIMIT 1', [groupId]);
    if (!call?.card_id) return { subject: '', detail: '' };
    const asked = db.get(
      `SELECT text, answer_id, at FROM feed_comments
       WHERE card_id = ? AND id = ? AND role = 'user' LIMIT 1`,
      [call.card_id, groupId],
    );
    if (!asked) return { subject: '', detail: '' };
    const answerId = asked.answer_id ?? '';
    const answered = answerId
      ? db.get(
        `SELECT text FROM feed_comments
         WHERE card_id = ? AND role = 'assistant' AND answer_id = ? LIMIT 1`,
        [call.card_id, answerId],
      )
      : db.get(
        `SELECT text FROM feed_comments
         WHERE card_id = ? AND role = 'assistant' AND at = ? LIMIT 1`,
        [call.card_id, asked.at + 1],
      );
    return {
      subject: activityExcerpt(asked.text),
      detail: activityExcerpt(answered?.text),
    };
  };

  /** Drop one card's calls, or every call when no card is named. */
  const clearModelCalls = (cardId = '') => {
    const card = asNonEmptyString(cardId);
    const where = card ? 'WHERE card_id = ?' : '';
    const row = db.get(`SELECT COUNT(*) AS count FROM feed_model_calls ${where}`, card ? [card] : []);
    const count = Math.max(0, Math.trunc(Number(row?.count) || 0));
    db.transaction(() => {
      db.run(`DELETE FROM feed_model_calls ${where}`, card ? [card] : []);
      db.run(
        `DELETE FROM feed_model_call_groups
         WHERE group_id NOT IN (SELECT DISTINCT group_id FROM feed_model_calls)`,
      );
    });
    return count;
  };

  /** Record or clear an explicit signal on a card. Signals live in SQL so they
   *  survive restarts and are available to any client of this server. */
  const setCardSignal = (cardId, signal, active) => {
    const id = asNonEmptyString(cardId);
    const name = asNonEmptyString(signal);
    if (!id || !name) throw new Error('a feed card signal needs a card id and a signal name');
    if (active) {
      db.run(
        `INSERT INTO feed_card_signals (card_id, signal, at) VALUES (?, ?, ?)
         ON CONFLICT(card_id, signal) DO UPDATE SET at = excluded.at`,
        [id, name, now()],
      );
    } else {
      db.run('DELETE FROM feed_card_signals WHERE card_id = ? AND signal = ?', [id, name]);
    }
  };

  const upsertCard = (card) => {
    const normalized = normalizeCard(card);
    db.transaction(() => {
      writeCardRow(normalized);
    });
    return normalized;
  };

  const readCard = (cardId) => {
    const id = asNonEmptyString(cardId);
    if (!id) return null;
    return readCards([id]).get(id) ?? null;
  };

  const readPreviewCards = ({ includeHidden = false } = {}) => {
    const rows = db.all(
      `SELECT id, work, label_key, askable, reply_to,
              source_session_id, source_session_ids, source_goal_id, session_title, title, directory_label,
              goal_status, objective_excerpt, body, answer_comment, issue_identifier, issue_title,
              issue_url, form_id, fingerprint, selection_json, video_object_path, video_poster_path, preview_json, created_at_ms,
              source_updated_at, source_idle_at, goal_updated_at
       FROM feed_cards
       WHERE ${includeHidden ? "" : "hidden = 0 AND "}preview_json != ''
       ORDER BY updated_at DESC`
    );
    return rows.map((row) => ({ card: cardFromRow(row), posts: [], commentCount: 0, liked: false }));
  };

  return {
    readImportedCardIds,
    syncCards,
    readCards,
    readCard,
    readPreviewCards,
    upsertCard,
    readPosts,
    appendPost,
    appendComments,
    readComments,
    appendModelCall,
    readModelCalls,
    readModelCallGroup,
    readModelCallGroupSummaryKey,
    readActivityContext,
    clearModelCalls,
    setCardSignal,
    close: () => db.close(),
  };
};

/**
 * Open the feed store for this machine's data dir. `null` means SQLite is not
 * available; the feed routes report that instead of silently showing nothing.
 */
export const createFeedStore = ({ dataDir, fileName = FILE_NAME, now, logger = console } = {}) => {
  const open = loadSqliteOpener();
  if (!open) {
    logger.warn?.('[feed] SQLite is unavailable; the feed store cannot open');
    return null;
  }

  let db = null;
  try {
    db = open(path.join(dataDir, fileName));
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    return openFeedStore(db, { now });
  } catch (error) {
    try {
      db?.close();
    } catch {
      // The open failure is the useful one.
    }
    logger.warn?.('[feed] the feed store could not open:', error?.message ?? error);
    return null;
  }
};
