// Data access for the feed surface. The card list, a single card's update, the
// card the reader creates, and related threads come from the OpenChamber server
// (`packages/feed/server/routes.js`); the shapes named here are that
// module's wire contract. A failed request becomes a `FeedRequestError`
// carrying the server's code, so the surface can tell a deferred update
// (`feed-deferred`) from a real failure. The fetcher is a parameter so these
// can be exercised against a stub.
//
// There is one card shape. A card is a record about the user's work: a session
// behind it, a title, and the facets that apply to it. What the surface may do
// with a card is on the card as capability flags, so nothing here branches on
// what kind of card it is. A delegated card is the one kind that may name no
// session at all: the delegator wrote it from session signals, and it stands
// on its own with weak source references.

export type FeedFetcher = (path: string, init?: RequestInit) => Promise<Response>;

export type FeedPost = {
  /** Stable within the card's history; a later post names this as its parent. */
  id: string;
  text: string;
  generatedAt: number;
  /** The post this one followed, or null for the card's first post. */
  parentId: string | null;
};

/** One card in the feed, whatever it is about. */
export type FeedCard = {
  id: string;
  /** The session behind the card: where its work lives and where a comment runs.
   * A delegated card may name none; its sessionTitle is then empty too. */
  sessionId: string;
  /** The session's title, for the card's source line. */
  sessionTitle: string;
  /** The kicker label, when the card is not a work card. */
  labelKey: string | null;
  title: string;
  directoryLabel: string;
  createdAt: number;
  updatedAt: number;
  /** A suggestion's text, a question's context, or a reply's text. */
  body: string | null;
  /** The comment a reply card answered. */
  answeredComment: string | null;
  goal: { status: string; objectiveExcerpt: string } | null;
  /** The card's posts, chronological (oldest first). A post never changes once written. */
  posts: FeedPost[];
  /** Whether the newest post still describes the session. */
  latestFresh: boolean;
  issue: { identifier: string; title: string; url: string } | null;
  /** The form waiting in the session, when this card points at one. */
  formId: string | null;
  /** The weak session references a delegated card carries. */
  sources?: Array<{ sessionId: string; title: string }>;
  canPost: boolean;
  canShowMedia: boolean;
  /** A recording card plays its video in place of an image overlay. */
  canPlayVideo: boolean;
  /** The object paths the server resolves through its own allowlisted source. */
  video?: { objectPath: string; posterPath: string };
  /** A live web preview (e.g. Firebase preview deploy) embeddable as an iframe card. */
  preview?: {
    url: string;
    provider?: string;
    branch?: string;
    prNumber?: number | null;
    commitSha?: string;
    label?: string;
    expiresAt?: number | null;
    updatedAt?: number;
  };
  /** Comments the card already holds. */
  commentCount: number;
  /** Explicit positive signal from the reader. */
  liked: boolean;
  /** The setup the card's session started with, when the card started one. */
  selection?: FeedCardSelection;
};

/** The project, model, and agent a card's session started with. */
export type FeedCardSelection = {
  projectId: string;
  directory: string;
  projectLabel: string;
  model: { providerID: string; id: string; label: string } | null;
  agent: { id: string; name: string } | null;
};

/** The bounded catalogues a correction picker offers. */
export type FeedSelectionOptions = {
  projects: Array<{ id: string; directory: string; label: string }>;
  models: Array<{ providerID: string; id: string; label: string }>;
  agents: Array<{ id: string; name: string }>;
  selection: FeedCardSelection;
};

/** A failed feed request. `code` is the server's code when the body carried one. */
export class FeedRequestError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'FeedRequestError';
    this.code = code;
  }
}

const errorFrom = async (response: Response, fallback: string): Promise<FeedRequestError> => {
  const body = await response.json().catch(() => null);
  const message = body?.error || fallback;
  const code = body?.code || 'feed-request-failed';
  return new FeedRequestError(message, code);
};

/** Keep wire text bounded and printable before it reaches a picker or a label. */
const asText = (value: string | null | undefined, limit: number): string =>
  String(value ?? '').slice(0, limit);

const cardPath = (cardId: string, suffix: string): string =>
  `/api/feed/cards/${encodeURIComponent(cardId)}/${suffix}`;

/** One page of a feed pass. `nextCursor` names where the next page starts. */
export type FeedCardPage = {
  cards: FeedCard[];
  nextCursor: string | null;
  /** The server started a new pass because the old cursor expired or ended. */
  reset?: boolean;
};

type FeedSelectionProjectWire = { id?: string; directory?: string; label?: string };
type FeedSelectionModelWire = { providerID?: string; id?: string; label?: string };
type FeedSelectionAgentWire = { id?: string; name?: string };
type FeedSelectionWire = {
  projectId?: string;
  directory?: string;
  projectLabel?: string;
  model?: FeedSelectionModelWire | null;
  agent?: FeedSelectionAgentWire | null;
};

const readSelection = (value: FeedSelectionWire | null | undefined): FeedCardSelection | undefined => {
  if (!value) return undefined;
  const projectId = asText(value.projectId, 200);
  const directory = asText(value.directory, 400);
  if (!projectId && !directory) return undefined;
  const rawModel = value.model;
  const model = rawModel
    ? {
      providerID: asText(rawModel.providerID, 100),
      id: asText(rawModel.id, 100),
      label: asText(rawModel.label, 200),
    }
    : null;
  const rawAgent = value.agent;
  const agent = rawAgent
    ? { id: asText(rawAgent.id, 100), name: asText(rawAgent.name, 200) }
    : null;
  return {
    projectId,
    directory,
    projectLabel: asText(value.projectLabel, 200),
    model: model && (model.providerID || model.id) ? model : null,
    agent: agent?.id ? agent : null,
  };
};

const readWireCard = (value: FeedCard): FeedCard => {
  const card = { ...value };
  const selection = readSelection(value.selection);
  if (selection) card.selection = selection;
  return card;
};

const readCardPage = async (response: Response, fallback: string): Promise<FeedCardPage> => {
  if (!response.ok) throw await errorFrom(response, fallback);
  const body = await response.json();
  return {
    cards: Array.isArray(body?.cards) ? body.cards.map(readWireCard) : [],
    nextCursor: body?.nextCursor || null,
    reset: body?.reset === true,
  };
};

export const readFeedCards = async (fetcher: FeedFetcher, cursor?: string | null): Promise<FeedCardPage> => {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return readCardPage(await fetcher(`/api/feed/cards${query}`), 'the feed could not load');
};

/**
 * What a created card answered with. The card is always the record the server
 * stored; `cards` is the refreshed list it rebuilt the feed with. It is absent
 * when that rebuild failed, and the surface then places the card itself.
 */
export type FeedCardCreated = {
  card: FeedCard;
  cards?: FeedCard[];
  nextCursor?: string | null;
};

const readCreatedCard = async (response: Response): Promise<FeedCardCreated> => {
  if (!response.ok) throw await errorFrom(response, 'the card could not be created');
  const body = await response.json().catch(() => null);
  // The created card is named by its id; without one the response says nothing
  // this surface can use.
  if (!body?.card?.id) {
    throw new FeedRequestError('the created card was not named', 'feed-invalid-response');
  }
  // SAFETY: the server's wire shape is `FeedCard`; the cast keeps the local
  // type in sync without widening the JSON parse, as `postFeedComment` does.
  return {
    card: readWireCard(body.card as FeedCard),
    cards: Array.isArray(body?.cards) ? (body.cards as FeedCard[]).map(readWireCard) : undefined,
    nextCursor: body?.nextCursor || undefined,
  };
};

/** Create one card from anything the reader typed. The text is the whole brief. */
export const createFeedCard = async (fetcher: FeedFetcher, context: string): Promise<FeedCardCreated> =>
  readCreatedCard(await fetcher('/api/feed/cards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context }),
  }));

/** The picker choices for changing a card's setup, scoped to one project. */
export const getFeedSelectionOptions = async (
  fetcher: FeedFetcher,
  projectId?: string,
): Promise<FeedSelectionOptions> => {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const response = await fetcher(`/api/feed/selection-options${query}`);
  if (!response.ok) throw await errorFrom(response, 'the setup options could not load');
  const body = await response.json();
  const projectRows: FeedSelectionProjectWire[] = Array.isArray(body?.projects) ? body.projects : [];
  const projects = projectRows
    .map((project) => ({
      id: asText(project?.id, 200),
      directory: asText(project?.directory, 400),
      label: asText(project?.label, 200),
    }))
    .filter((project) => project.id && project.directory);
  const modelRows: FeedSelectionModelWire[] = Array.isArray(body?.models) ? body.models : [];
  const models = modelRows
    .map((model) => ({
      providerID: asText(model?.providerID, 100),
      id: asText(model?.id, 100),
      label: asText(model?.label, 200),
    }))
    .filter((model) => model.providerID && model.id);
  const agentRows: FeedSelectionAgentWire[] = Array.isArray(body?.agents) ? body.agents : [];
  const agents = agentRows
    .map((agent) => ({
      id: asText(agent?.id, 100),
      name: asText(agent?.name, 200),
    }))
    .filter((agent) => agent.id);
  return {
    projects,
    models,
    agents,
    selection: readSelection(body?.selection) ?? {
      projectId: '',
      directory: '',
      projectLabel: '',
      model: null,
      agent: null,
    },
  };
};

/** A Keep or Change answer for one card. It affects later cards only. */
export const recordFeedSelectionFeedback = async (
  fetcher: FeedFetcher,
  cardId: string,
  feedback: { kept: boolean; selection: FeedCardSelection },
): Promise<void> => {
  const response = await fetcher(cardPath(cardId, 'selection-feedback'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(feedback),
  });
  if (!response.ok) throw await errorFrom(response, 'the setup choice could not be saved');
};

/**
 * Ask for suggestions grounded in the cards and their linked issues. The server
 * reuses a recent generation, so opening the feed again is cheap, and answers
 * with the refreshed card list. A failed call is not an empty set: the caller
 * keeps the cards it already has.
 */
export const generateFeedIdeas = async (fetcher: FeedFetcher): Promise<FeedCardPage> =>
  readCardPage(await fetcher('/api/feed/ideas', { method: 'POST' }), 'suggestions could not be written');

/**
 * The card's posts, oldest first. A call costs nothing when the newest post
 * still describes the session; `force` asks for a new post even then, which
 * joins the history without touching what is already posted.
 */
export const readFeedPosts = async (
  fetcher: FeedFetcher,
  cardId: string,
  options?: { force?: boolean },
): Promise<FeedPost[]> => {
  const force = options?.force === true ? '?force=1' : '';
  const response = await fetcher(`${cardPath(cardId, 'update')}${force}`, { method: 'POST' });
  if (!response.ok) throw await errorFrom(response, 'the update could not be written');
  const body = await response.json();
  return Array.isArray(body?.posts) ? body.posts : [];
};

type FeedEngagementKind = 'view' | 'open' | 'comment' | 'skip';

type FeedEngagementEvent = {
  sessionId: string;
  kind: FeedEngagementKind;
  dwellMs?: number;
};

/**
 * How the feed was used, for ordering the next pass. Best effort: a dropped
 * batch costs a little relevance and nothing else.
 */
export const recordFeedEngagement = async (
  fetcher: FeedFetcher,
  events: FeedEngagementEvent[],
): Promise<void> => {
  if (events.length === 0) return;
  try {
    await fetcher('/api/feed/engagement', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    });
  } catch {
    // Ignored on purpose; see above.
  }
};

export const setFeedCardLiked = async (fetcher: FeedFetcher, cardId: string, liked: boolean): Promise<void> => {
  const response = await fetcher(cardPath(cardId, 'like'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ liked }),
  });
  if (!response.ok) throw await errorFrom(response, 'the like could not be saved');
};

export type FeedComment = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  /**
   * Where a sent comment went: the session it ran in, by id and title.
   * Provenance, not content.
   */
  askedIn?: { sessionId: string; title: string } | null;
};

type FeedCommentBody = {
  text: string;
  threadSessionId?: string;
  mode?: 'chat' | 'agent';
};

/**
 * What the server did with a comment. A thread reply and an `ask` run in a
 * session; an `answer` was read and replied to without touching one. A reply to
 * a work card joins the feed, so `cards` carries the refreshed list; a reply to
 * a suggestion or a question stays in that card's sheet, and `cards` is absent.
 */
type FeedCommentResult =
  | { action: 'ask' }
  | { action: 'answer'; cards?: FeedCard[]; nextCursor?: string | null };

/**
 * Sends one comment. A thread comment prompts that thread's session; a
 * top-level comment is read first, and either prompts the card's own session
 * (`ask`) or is answered by the feed (`answer`).
 */
export const postFeedComment = async (
  fetcher: FeedFetcher,
  cardId: string,
  body: FeedCommentBody,
): Promise<FeedCommentResult> => {
  const response = await fetcher(cardPath(cardId, 'comments'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await errorFrom(response, 'the comment could not be sent');
  const result = await response.json().catch(() => null);
  const action = result?.action === 'answer' ? 'answer' : 'ask';
  if (action === 'answer' && Array.isArray(result?.cards)) {
    // SAFETY: the server's wire shape is `FeedCard`; the cast keeps the local
    // type in sync without widening the JSON parse.
    return {
      action: 'answer',
      cards: result.cards as FeedCard[],
      nextCursor: result?.nextCursor || null,
    };
  }
  if (action === 'answer') return { action: 'answer' };
  return { action: 'ask' };
};

/**
 * Reads a card's comment thread. The card's own log carries every comment and
 * each one's provenance; a `threadSessionId` names one of the card's related
 * sessions instead, whose conversation lives in that session's transcript.
 * `running` says a turn is still in flight in the session behind the thread.
 */
export const readFeedComments = async (
  fetcher: FeedFetcher,
  cardId: string,
): Promise<{ running: boolean; messages: FeedComment[] }> => {
  const response = await fetcher(cardPath(cardId, 'comments'));
  if (!response.ok) throw await errorFrom(response, 'the comments could not be read');
  const body = await response.json();
  return {
    running: body?.running === true,
    messages: Array.isArray(body?.messages) ? body.messages : [],
  };
};

/**
 * The image the session left behind, when there is one. A missing picture is
 * not a failure: the card is text-first and media only decorates it, so every
 * failure answers null instead of an error state.
 */
export const readFeedMedia = async (fetcher: FeedFetcher, cardId: string): Promise<string | null> => {
  const response = await fetcher(cardPath(cardId, 'media'));
  if (!response.ok) return null;
  const body = await response.json();
  return body?.media?.path ?? null;
};

/** The small-model calls the feed makes. One processing may hold several. */
export type FeedActivityKind =
  | 'update'
  | 'threads'
  | 'intent'
  | 'answer'
  | 'ideas'
  | 'authored'
  | 'card-project'
  | 'card-selection'
  | 'delegation-gate'
  | 'delegation-synthesis';

/** Metadata for one model call, without the prompt and reply bodies. */
type FeedActivityCall = {
  id: number;
  groupId: string;
  kind: FeedActivityKind;
  cardId: string;
  sessionId: string;
  commentId: string;
  /** The card or session the call was about. Empty when there is none. */
  label: string;
  startedAt: number;
  durationMs: number;
  providerID: string;
  modelID: string;
  source: string;
  status: 'ok' | 'error';
  errorCode: string;
  inputTruncated: boolean;
};

export type FeedActivitySummaryKey =
  | 'feed.activity.summary.update.success'
  | 'feed.activity.summary.update.failure'
  | 'feed.activity.summary.threads.success'
  | 'feed.activity.summary.threads.failure'
  | 'feed.activity.summary.intent.success'
  | 'feed.activity.summary.intent.failure'
  | 'feed.activity.summary.answer.success'
  | 'feed.activity.summary.answer.failure'
  | 'feed.activity.summary.ideas.success'
  | 'feed.activity.summary.ideas.failure'
  | 'feed.activity.summary.authored.success'
  | 'feed.activity.summary.authored.failure'
  | 'feed.activity.summary.cardProject.success'
  | 'feed.activity.summary.cardProject.failure'
  | 'feed.activity.summary.cardSelection.success'
  | 'feed.activity.summary.cardSelection.failure'
  | 'feed.activity.summary.delegationGate.success'
  | 'feed.activity.summary.delegationGate.failure'
  | 'feed.activity.summary.delegationSynthesis.success'
  | 'feed.activity.summary.delegationSynthesis.failure'
  | 'feed.activity.summary.commentAnswered'
  | 'feed.activity.summary.commentAnswerFailed'
  | 'feed.activity.summary.commentIntentFailed'
  | 'feed.activity.summary.delegationWritten'
  | 'feed.activity.summary.delegationWriteFailed'
  | 'feed.activity.summary.delegationGateFailed'
  | 'feed.activity.summary.genericSuccess'
  | 'feed.activity.summary.genericFailure';

/** One stored activity summary for a processing, which may contain several calls. */
export type FeedActivitySummary = {
  id: number;
  groupId: string;
  summaryKey: FeedActivitySummaryKey;
  kinds: FeedActivityKind[];
  label: string;
  /** The user's comment, when the processing came from a comment. */
  subject: string;
  /** A short excerpt of the generated reply, when one is stored. */
  detail: string;
  startedAt: number;
  durationMs: number;
  callCount: number;
  status: 'ok' | 'error';
  errorCode: string;
};

/** One call with the whole prompt that left the process and the raw reply. */
export type FeedActivityTrace = FeedActivityCall & {
  errorMessage: string;
  requestText: string;
  responseText: string;
};

type FeedActivityPage = {
  groups: FeedActivitySummary[];
  /** The next page's `before` value, or null at the end. */
  nextCursor: string | null;
};

/** Stored summary and metadata for one processing. */
export type FeedActivityGroup = {
  id: string;
  summaryKey: FeedActivitySummaryKey;
  label: string;
  subject: string;
  detail: string;
  cardId: string;
  sessionId: string;
  commentId: string;
  startedAt: number;
};

/**
 * The feed's model calls, newest first. `kinds` narrows the log to a family and
 * `cardId` to one card's processings. A failed read throws so the sheet can say
 * it failed instead of showing an empty log.
 */
export const readFeedActivity = async (
  fetcher: FeedFetcher,
  options: { limit?: number; before?: string | null; kinds?: FeedActivityKind[]; cardId?: string | null } = {},
): Promise<FeedActivityPage> => {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  if (options.before) params.set('before', options.before);
  if (options.cardId) params.set('cardId', options.cardId);
  if (options.kinds && options.kinds.length > 0) params.set('kind', options.kinds.join(','));
  const query = params.toString();
  const response = await fetcher(`/api/feed/activity${query ? `?${query}` : ''}`);
  if (!response.ok) throw await errorFrom(response, 'the activity could not be read');
  const body = await response.json();
  // SAFETY: the server's wire shape is the activity page; the cast keeps the
  // local type in sync without widening the JSON parse.
  return {
    groups: Array.isArray(body?.groups) ? body.groups as FeedActivitySummary[] : [],
    nextCursor: body?.nextCursor || null,
  };
};

/** Every call of one processing, oldest first, with full prompts and replies. */
export const readFeedActivityGroup = async (
  fetcher: FeedFetcher,
  groupId: string,
): Promise<{ group: FeedActivityGroup; calls: FeedActivityTrace[] }> => {
  const response = await fetcher(`/api/feed/activity/${encodeURIComponent(groupId)}`);
  if (!response.ok) throw await errorFrom(response, 'the processing could not be read');
  const body = await response.json();
  if (!body?.group?.id || !Array.isArray(body?.calls)) {
    throw new FeedRequestError('the processing was not named', 'feed-invalid-response');
  }
  // SAFETY: the server's wire shape is the trace group; the cast keeps the
  // local type in sync without widening the JSON parse.
  return {
    group: body.group as FeedActivityGroup,
    calls: body.calls as FeedActivityTrace[],
  };
};

/** Drop one card's stored calls, or the whole log when no card is named. */
export const clearFeedActivity = async (fetcher: FeedFetcher, cardId?: string | null): Promise<number> => {
  const query = cardId ? `?cardId=${encodeURIComponent(cardId)}` : '';
  const response = await fetcher(`/api/feed/activity/clear${query}`, { method: 'POST' });
  if (!response.ok) throw await errorFrom(response, 'the activity could not be cleared');
  const body = await response.json().catch(() => null);
  return Math.max(0, Number(body?.cleared) || 0);
};
