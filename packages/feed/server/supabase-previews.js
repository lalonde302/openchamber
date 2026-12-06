// Reads deploy preview rows from a Supabase PostgREST table and upserts them as
// feed cards. This is the bridge for CI systems that cannot reach OpenChamber
// directly (e.g. GitHub Actions): CI upserts a row; OpenChamber pulls rows.

import { asNonEmptyString, isPlainObject } from './guards.js';

const PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/i;
const TABLE_PATTERN = /^[a-zA-Z0-9_]{1,64}$/;
const DEFAULT_TABLE = 'openchamber_feed_previews';

const readConfig = (env) => {
  const projectRef = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_PROJECT_REF) ?? '';
  const key = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_PREVIEWS_KEY)
    ?? asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_KEY)
    ?? asNonEmptyString(env?.SUPABASE_SERVICE_ROLE_KEY)
    ?? asNonEmptyString(env?.SUPABASE_ANON_KEY)
    ?? '';
  const tableRaw = asNonEmptyString(env?.OPENCHAMBER_FEED_SUPABASE_PREVIEWS_TABLE) ?? DEFAULT_TABLE;
  const table = TABLE_PATTERN.test(tableRaw) ? tableRaw : DEFAULT_TABLE;
  if (!PROJECT_REF_PATTERN.test(projectRef) || !key) return null;
  return { projectRef, key, table };
};

const toTimestamp = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  const time = Date.parse(asNonEmptyString(value) ?? '');
  return Number.isFinite(time) && time > 0 ? time : 0;
};

const normalizeRow = (row) => {
  if (!isPlainObject(row)) return null;
  const url = asNonEmptyString(row.url);
  if (!url) return null;
  let safeUrl = '';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') safeUrl = u.toString();
  } catch {
    return null;
  }
  if (!safeUrl) return null;

  const provider = asNonEmptyString(row.provider) ?? 'firebase-hosting';
  const repo = asNonEmptyString(row.repo) ?? '';
  const branch = asNonEmptyString(row.branch) ?? '';
  const commitSha = asNonEmptyString(row.commit_sha) ?? asNonEmptyString(row.commitSha) ?? '';
  const label = asNonEmptyString(row.label) ?? '';
  const prUrl = asNonEmptyString(row.pr_url) ?? asNonEmptyString(row.prUrl) ?? '';
  const rawPr = Number(row.pr_number ?? row.prNumber);
  const prNumber = Number.isFinite(rawPr) && rawPr > 0 ? Math.trunc(rawPr) : null;
  const title = asNonEmptyString(row.title)
    ?? (prNumber ? `PR #${prNumber} preview` : (branch ? `Preview: ${branch}` : 'Preview deploy'));
  const body = asNonEmptyString(row.body)
    ?? [repo, branch, commitSha ? commitSha.slice(0, 12) : ''].filter(Boolean).join(' · ');
  const updatedAt = toTimestamp(row.updated_at ?? row.updatedAt) || Date.now();
  const expiresAt = toTimestamp(row.expires_at ?? row.expiresAt) || null;
  const idSeed = asNonEmptyString(row.id)
    ?? `${provider}:${repo}:${prNumber ? `pr-${prNumber}` : branch || commitSha || safeUrl}`;

  // Stable id so redeploys update the same card.
  const id = `preview-${Buffer.from(idSeed).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || idSeed.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)}`;

  return {
    id,
    work: false,
    labelKey: 'feed.preview.kicker',
    askable: false,
    replyTo: '',
    sourceSessionId: '',
    sources: [],
    sourceGoalId: null,
    sessionTitle: '',
    title: title.slice(0, 120),
    directoryLabel: repo || provider,
    goalStatus: null,
    objectiveExcerpt: '',
    body: body.slice(0, 280),
    answerComment: '',
    issue: prNumber ? { identifier: `#${prNumber}`, title: title.slice(0, 120), url: prUrl } : null,
    formId: null,
    fingerprint: `${id}:${commitSha}:${safeUrl}`,
    createdAt: updatedAt,
    sourceUpdatedAt: updatedAt,
    sourceIdleAt: 0,
    goalUpdatedAt: 0,
    preview: {
      url: safeUrl,
      provider,
      branch,
      prNumber,
      commitSha,
      label,
      expiresAt,
      updatedAt,
    },
  };
};

export const createSupabasePreviewSync = ({
  env = process.env,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) => {
  const readConfigSafe = () => readConfig(env);

  const listRows = async () => {
    const config = readConfigSafe();
    if (!config) return [];
    const url = `https://${config.projectRef}.supabase.co/rest/v1/${config.table}?select=*&order=updated_at.desc&limit=50`;
    const response = await fetchImpl(url, {
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`supabase preview read failed (${response.status}): ${text.slice(0, 200)}`);
    }
    const body = await response.json().catch(() => []);
    return Array.isArray(body) ? body : [];
  };

  const syncIntoStore = async (feedStore) => {
    const config = readConfigSafe();
    if (!config || !feedStore?.upsertCard) return { ok: false, reason: 'unconfigured' };
    const rows = await listRows();
    const cards = rows.map(normalizeRow).filter(Boolean);
    for (const card of cards) {
      feedStore.upsertCard(card);
    }
    return { ok: true, count: cards.length, at: now() };
  };

  return { readConfig: readConfigSafe, listRows, syncIntoStore };
};
