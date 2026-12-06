# Feed

A vertical card feed over the user's own work, served at `/feed.html` by every
OpenChamber server. Each server ships the feed, so opening a server's own
`/feed.html` is how the feed connects to that server. The OpenChamber app has
no entry point: bookmark or open `feed.html` for the instance you want. A
separate private Electron app, `packages/feed-desktop`, pairs with any
OpenChamber server and uses this same UI and wire contract.

Everything that scrolls is one
card: an entity with an id, a title, and whichever attachments its writer gave
it. There are no card kinds. A card may carry a session it points at, the
session's own work (which is what makes posting and media its
capabilities), a goal, a statement of what it holds, weak source references, a
linked issue, a pending form, the comment a reply answered, and whether comments
on it may run in a session. Most cards are work units, a session's goal when it has one and
otherwise an active chat session; a question waiting in another session, a
generated suggestion and a reply to the user's own comment are cards too, each
through its own attachments. A card's caption is a short update generated on
demand with Small Model. Every card is commentable, and a comment on any card
is also a way in: the feed reads it and either replies as a card, or runs it in
a session when it plainly asks for work and the card is askable.

Everything here reads the machine's own OpenCode sessions through the same
Small Model chain the user configured for OpenChamber. Nothing is sent to a
service of ours.

## Layout and publishing

The feed is its own private package, `@openchamber/feed`, with `server/`
(this module) and `ui/` (the React surface). Neither side imports the web
server at runtime: web's owning helpers the feed used before the move are
injected by `feature-routes-runtime.js` (`readObjective`,
`readPendingRequests`, archive state, the event hub, the small-model
service, the delegator's `getTargets`), and web build stages `server/` into
`packages/web/server/feed-generated/` with `scripts/stage-feed.mjs`. The
published `@openchamber/web` tarball includes that staged copy, so no new
npm package ships. `ui/` stays in the source tree and is compiled by web's
Vite build through the `@openchamber/feed` alias.

`packages/web/feed.html` and `packages/web/src/feed-main.tsx` remain the
server-hosted entry points. `packages/web/feed-desktop.html` and
`packages/web/src/feed-desktop-main.tsx` mount the same UI in the standalone
app. Host chrome stays in `packages/ui`: `lib/feedSurface.ts`,
and `lib/i18n/messages/feed.i18n.ts`.

## Ownership

- `compose.js` owns the card rules: which sessions become cards, the cap, the
  freshness rule, the attachments every card is written with, the display
  order, and the shape the surface receives. Pure.
- `pass.js` owns the short-lived reading of the pool: cursor encoding, page
  slices, and pass expiry.
- `store.js` owns the feed's SQLite file: card snapshots of every writer, posts,
  the comment log, and the model-call trace, each keyed by card id or group.
- `prompt.js` owns the prompts, their response schemas, and every input bound.
- `runtime.js` owns SDK reads, the archive check, generation, the local-endpoint
  guard, and the caches.
- `ideas.js` owns the stored suggestions: validation, expiry, the cap, and the
  file on disk.
- `delegated.js` owns the stored standalone records: validation, expiry, the cap,
  and the file on disk. The delegator's cards, the cards the reader creates
  from a note, and cards written from Supabase video uploads live there.
- `supabase-video.js` owns the self-authenticated video ingress: the server-side
  config, the HMAC over the raw webhook body, the payload bounds, the recording
  card, and the range-aware read of the stored bytes.
- `delegator.js` owns the event-driven decisions: the quiet window, the gate,
  the synthesis, and what it writes.
- `answers.js` owns the stored replies: validation, expiry, the per-card cap,
  the total cap, and the file on disk.
- `intent.js` owns comment reading: its prompt and schema, parsing, and the
  clamp that keeps session runs only when sure.
- `routes.js` owns the HTTP surface and the status each failure keeps.
- `trace.js` owns the best-effort model-call trace: the group, the prompt, the
  raw reply, and the rule that a failed trace write never fails a reply.
- `../small-model/DOCUMENTATION.md` owns provider/auth resolution, generation,
  output limits, and overflow behavior.

## Cards

One card shape reaches the surface, whatever the card is about. A card carries
its id, the session behind it, the session's title, its own title, the project
label, and only the facets that apply: the goal, the caption and its posts, a
suggestion's body, a linked issue, the form it points at, the comment a reply
answered, and a video attachment when its writer supplied one. What the surface
may do with a card is on the card as capability flags: `canPost`,
`canListThreads`, `canShowMedia`, `canPlayVideo`. `updatedAt` carries the card's
recency: a session's last activity, or a side card's creation time. The surface
has no card kinds to branch on; the label that titles a non-work card
(`feed.idea.kicker`, `feed.recording.kicker`, and their siblings) is presentational
data the writer stamped.

A card that names no session shows no open-session action: its `sessionId` is
empty on the wire, and its weak source references, when its writer gave some,
travel as `sources`. The store holds them in `source_session_ids` as JSON;
`source_session_id` stays the first source, or empty when the card has none.

The card lives in `feed_cards`, one row per card, carrying the attachments its
writer gave it. One feed pass
reconciles everything into the store in a single write: work snapshots from the
session composition, question snapshots from the pending forms, suggestion
snapshots from the idea store, delegated snapshots from the delegated store, and reply snapshots from the answer store. A
card the pass no longer contains is hidden, and its posts and comments wait for
the day it comes back. The list the surface receives is read back newest first,
so the client never sorts. The order is then frozen into a pass (`pass.js`) and
served eight cards at a time; the cursor names that pass and offset, so later
pages do not rebuild the order the reader already saw.

A `feed.sqlite` written before the unified store gets the newer card columns
added in place when it opens; the rows it already holds keep their values and
read back with empty facets. Older stores drop the unused `dismissible` column
when they open.

Work sessions compose as before. A session becomes a card when it has an id, is
not a subagent (`parentID`), and is not archived. Archived means the archive
store knows it or `session.time.archived` is set. A session with a goal is
always a card, however old. A session without a goal is a card only while it
moved within the last 14 days and has a title. Work cards are ordered by last
activity, newest first, and capped at 40; the cap drops the oldest fallback
cards only. The archive store is the authority on what the user put away; when
it is missing or unreadable the request fails instead of showing put-away
sessions as live.

Goal cards carry a bounded objective excerpt. The objective lives in a file
under the data dir (`../session-goal/objectives.js`), so the runtime reads it
for cards whose metadata carries no inline objective.

A session's project directory is `session.location.directory` in OpenCode 2.x,
not a top-level `directory`. The feed scopes its client, its message reads and
its Small Model lookup by that directory, so reading the wrong field detaches
the surface from the project it describes (no labels, no project config).
`normalizeSessionRow` is the single place that reads it.

Every card has an `id`. A work card's id is its session id, so the existing
routes and the surface's per-session state keep working. The cards a writer
proposes have their own ids: `question-<formId>`, `idea-<hash>`, and
`answer-<hash>`. A reply card is the feed's answer to one of the user's comments
on a work card; it carries the comment it answered and points at the session it
came from.

## Questions

A pending form is an open question the agent asked in another session. The
server already keeps those per session in `session-runtime`'s pending-request
snapshot; the feed reads that snapshot through `readPendingRequests`, with no
model call and no new egress. Each form becomes a question card with the
form title, the session title, and the project label. The surface links to the
session, where the form UI already renders, and the card is commentable like
any other. The feed never answers a form.

Only a top-level, unarchived session the feed already knows can own one. A form
in a subagent, an archived session, or a session deleted since the event is
skipped. Questions are capped at five and take their place in the chronological
list by the session's last activity. The snapshot is live state, so an answered
or cancelled form leaves the next card list. A failed snapshot read logs and
drops the question cards; it never fails the work cards.

The snapshot covers forms asked while this server process has been running.
A form that predates a restart stays visible in the session's own composer and
is not fanned out into the feed: reading pending forms per directory would start
every project's location, which the feed deliberately avoids on open.

## Delegated cards

A delegated card is a record the delegator wrote from session signals, standing
on its own: an id of its own, a title, a body, weak source references, and its
own comment log. A session ending neither owns nor kills the card, and deleting
a session leaves it standing. The record store also holds the cards the reader
creates from a note and the cards written from uploaded videos; they carry their
own label. An authored card that asks for work carries the session it started as
its first source and is askable. A card-only note carries neither. Suggestions
and delegated cards share the same chronological pool as the work cards, capped
at nine.

`feed-delegated.json` in the data dir holds the cards. They expire after thirty
days of no signal, and the store keeps twenty. A missing or malformed file
restores nothing. A card update lands as a new post in the feed store, appended
after the ones before it, so a card's history reads like any work card's.

A comment on a delegated card is answered from the card and its log. Its writer
stamped it not askable, so even a comment the reading classifies as work is
answered here: the ask path never runs. An authored card that started a session
is askable, so the same intent reading can send a directing comment to it; a
card-only authored note is answered from its card and log like any other.
Threads, media and posted captions are not delegated-card capabilities.

## Delegator

The delegator turns finished exchanges into those cards. It subscribes to the
shared global event hub the way every other server-side consumer does: an idle
status arms a quiet window per session, a new turn cancels what was armed, and
a decision only runs after the session has been quiet. There is no backfill and
no timer of its own; a decision that arrives while the session moved on is
aborted rather than written.

One decision is two small-model calls. A gate reads the finished exchange, the
session title, the project label, and the titles of the cards the feed already
holds, and answers whether the exchange is worth a card; most are not, and that
is the cheap path. When the gate says yes, its reason names the angle a reader
would care about, and the synthesis reads the latest exchanges, the goal
objective, that angle, and the existing delegated cards with their bodies, and
answers `create`, `update`, or `ignore`. The card leads with the angle the gate
spotted: the title is a hook a reader would stop to open, often a question, and
the body opens with the reason to care. A question the work does not settle
stays a question in the body. Mechanism phrasing, invented results, and guesses
stated as results are excluded by name. A created card carries the source
session as a weak reference; an update names an existing card id, and an id the
model invented is dropped. A fingerprint of the sources and title keeps a card
from being written twice.

The same rules the rest of the feed follows apply here. No model, no
credentials, or a local endpoint that serves the session's own model: the
decision quietly does nothing, because a side call would evict that prompt
cache. A subsession, a reverted history, or an archived session produces
nothing. Delegation is opt-in: `feedDelegatorEnabled` is off by default, read
from settings at use time, and its control hides in VS Code, where no server
and no feed surface exist. The decision model is the Small Model chain the
user configured; nothing here talks to a provider directly.

## Cards the reader creates

The feed's bottom bar carries one action: create a card from anything the
reader types. The note is the whole brief. One Small Model call returns a title,
body, and `startSession`. Baseline guidance draws the line at work: plans,
builds, investigations, changes, and decisions start a session. Thoughts to
keep, references, observations, and questions to revisit stay card-only. When
the flag is missing or unreadable, the note stays card-only: no side effect is
started without a decision to start one.

A card-only note is stored with no session, no sources, no setup, and
`askable: false`. Its comments are answered from the card and its log. No
project, model, agent, or saved feedback enters this path.

When `startSession` is true, a second call picks a project from the configured
projects, and a third picks a model and an agent from that project's OpenCode
catalogues. All three read the note, not the rest of the feed. An invalid or
missing project falls back to the default OpenCode directory; an invalid or
missing model or agent leaves OpenCode's own default in place. Past Keep and
Change answers are shown as hints to the two setup calls, never as an override
of the decision.

Once the setup is chosen, the server creates an OpenCode session in that
directory with that model and agent, then sends the note verbatim as the
session's first prompt. The card is written only after the prompt is accepted:
it carries the session as its first source, `askable: true`, and the chosen
setup. A session that cannot be created, or a first prompt that fails, leaves no
card and no session; a card store failure removes the session too, so a retry
cannot leave a half-finished run behind. The session-created event reaches the
main UI once the card is stored, so no removed session is announced. The title
is a hook a reader would stop to open and the body opens with the reason to
care; a question the note leaves open stays a question. The card shares the
record lifecycle (thirty days, twenty stored, the record display cap), and the
fingerprint memory does not apply: the same note typed again is a new card,
because the fingerprint is the note plus the creation time.

`POST /api/feed/cards` takes `{ context }` and answers
`{ card, cards?, nextCursor? }`. `cards` is the refreshed list and `nextCursor`
continues from it; both are absent when the list could not be rebuilt, and the
card is answered regardless, because it is stored before the list is read and
the surface places it itself. An empty or overlong note is 400
(`context-required`, `context-too-long`); a missing model is 404 and missing
credentials 503; an unreadable answer is 502 and stores nothing. A failed record
write surfaces instead of reporting success, so the reader keeps the note and a
retry cannot claim a card that was never written. The action runs whether or
not `feedDelegatorEnabled` is on: it is the reader asking for a card, not the
delegator deciding to make one.

`GET /api/feed/selection-options?projectId=...` answers the bounded project,
model, and agent catalogues for the correction pickers. An unknown project id
uses the default directory. `POST /api/feed/cards/:cardId/selection-feedback`
takes `{ kept, selection }` and stores one answer per card in
`feed-selection-feedback.json` under the data dir: the newest answer replaces
the old, entries expire after ninety days, and at most fifty are kept. A Keep
answer records approval; a Change answer records the replacement setup. Both
affect later cards only. The running session keeps the setup it started with;
the card never rewrites a session.

## Supabase video cards

A Postgres trigger on `storage.objects` watches the `tpg-demos` bucket and POSTs
one `INSERT` event per new `video/*` object to
`POST /api/feed/supabase-video`. The route carries its own authority: UI auth is
not in the chain, and a valid `sha256=<hex>` HMAC over the exact raw body in
`x-oc-signature` is required. The shared secret comes from the server
environment (`OPENCHAMBER_FEED_SUPABASE_WEBHOOK_SECRET`); enterprise mode refuses
the request with `403 enterprise_mode` before the signature is read. The bucket
and project ref are server environment too
(`OPENCHAMBER_FEED_SUPABASE_BUCKET`, `OPENCHAMBER_FEED_SUPABASE_PROJECT_REF`), so
a caller cannot name another bucket or another project. A body the server cannot
verify is 401, an event outside the bucket or without a video mimetype is 400,
and missing configuration is 503. Nothing is signed with a Small Model and no
session is read on this path.

One accepted insert writes a delegated recording card: a title derived from the
filename, the object path as its body, a `feed.recording.kicker` label, and a
video attachment holding the object path and its expected poster. A repeated
delivery finds the same card by fingerprint and changes nothing. The cards share
the delegated lifetime: thirty days and twenty stored. Writing one invalidates
the pass cache, so the next feed load or refresh composes the pool again; there
is no live push in this version.

`GET /api/feed/cards/:cardId/media/video` and
`GET /api/feed/cards/:cardId/media/poster` stream the bytes through this server.
The URL is built from the configured project ref and bucket, never from the
webhook body, and `Range` is forwarded so a browser can seek. Only a card that
holds a validated video attachment answers these routes; an unknown card is 404.
The Supabase trigger lives in the linked app's migration and reads the webhook
URL and secret from Vault, so no hostname is baked into this repository.

## Ideas

An idea is a generated suggestion grounded in the user's own work. One call
reads the six most recent sessions, each with its title, goal excerpt, current
caption, project label, and up to three linked issue snapshots. Linked issues
come from `metadata.openchamber.linked_issues`, so no GitHub, GitLab or Linear
request is made and no issue body is read. The prompt asks for up to three
ideas; each must name a source session from that list and may name one issue
belonging to that session. Each idea states the outcome to accomplish or decide,
in the reader's terms: a plan of technical steps or a status observation is too
fine-grained for a card, and an idea that only says where the work stands is
dropped by the prompt. The prompt also asks each idea to say which project
its work belongs to when the idea alone would not, taking the name from the
source's project line. An unknown session or issue is dropped, as are
duplicates.

`feed-ideas.json` in the data dir holds the suggestions. Ideas expire after
seven days and the store keeps twelve. The file is a cache: a missing or
malformed file restores nothing. A generation is reused for six hours, so
opening the feed again is cheap. `POST /api/feed/ideas` forces a new pass with
`?force=1` and answers with the refreshed card list and the cursor that
continues from it.

The surface shows an idea with its source session and linked issue, an Open
session action, and a comment action. A suggested idea never starts a session by
itself; only a user comment can, and only when the reading is sure it asks for
work.

Questions, replies, and the records writers proposed all take their place in
the chronological list. Their display caps stay at five, four, and nine. A new
pass rebuilds the same newest-first order, so a suggestion can reappear in a
later pass until it expires. Reply cards stay until they age out of
`feed-answers.json`.

## Answers

A top-level comment on a card is read once. `intent.js` classifies it as
`ask` or `answer` and asks how much of the feed's own material an answer needs.
A run in the user's project is only chosen when the reader is sure (`>= 0.7`); an
unclear comment is answered and touches nothing. On a card that records a
direction — a suggestion, a delegated record — the reading flips its default:
a comment that reacts to the direction, agreeing or criticizing or telling it to
go, is `ask`, so the agent behind the card starts on it. The answer path reads
only the card and the related sessions the reading asked for, writes one reply
with the small model, stores it in `feed-answers.json`, and returns the
refreshed card list and its cursor with no session prompt. The reply names the project when it
needs to be clear which work it is about. On a record card the reply engages
with the push — it takes criticism and reframes, or poses the questions that
decide how to proceed — and never restates where the work stands; a status
report is not a reply. A reply inside a thread stays on the thread path.
The reading and the reply are two small-model calls, synchronous to the request,
and nothing runs when idle.

A reply card exists for a comment on a work card. A comment on a suggestion or
a question is answered into that card's own comment log, and the feed adds no
reply card for it: the sheet polls once and the exchange is already there.
Reply cards do not start sessions by themselves.

`feed-answers.json` holds replies. They expire after seven days, the store keeps
forty, and at most four per card. A missing or malformed file restores nothing.
The reply card is removed when its card session is gone from the feed.

## Posts

A card's update is a post: a short text the small model wrote about the
session, fixed once written. Posts live in the feed store (`feed_posts`), one
row per post with the `card_id` it belongs to, oldest first, each
`{ id, text, generatedAt, parentId }` where `parentId` names the post it
followed. Nothing already posted is ever rewritten; new work produces a new
post that chains onto the newest one. The store keeps the newest
`MAX_STORED_POSTS` posts, and a card carries at most the newest
`MAX_CARD_POSTS` on the wire.

A post carries the source revision it was written against: the session's
`time.idle`, the goal's id and its `updatedAt`. The card carries the revision
it last saw. A post is current while its revision is at or after the card's.
OpenCode moves `time.idle` at every turn end and the goal's `updatedAt` moves
whenever the goal changes, so a post written before either says nothing about
the current state. Only the newest post is judged: an earlier post stays on
the card whatever the session does next.

Posts written before the feed store existed live in
`metadata.openchamber.feed`. They are imported once per card, on the first
reconcile or generation that sees the card. A legacy post that was fresh when
it was imported keeps the revision it was judged against, so it does not force
a regeneration on the first look. Session metadata is never written again; the
pre-posts `{ text, generatedAt }` keys and the posts array are left as they
are.

`POST /api/feed/cards/:cardId/update` serves the stored posts when the
newest is still current and posts a new one otherwise; `?force=1` posts a new
one regardless. Only a work card can post: a card without the capability
answers `404 unsupported-card-action`. The prompt carries the previous post's text, so the next post
continues the work instead of restating it. The result is clamped to 400
characters and appended to the card's history in the store. A failed append
costs a regeneration later, never the answer the caller is holding.

## Media

A card shows one picture when the session produced one: the newest image the
conversation itself names — a markdown image in an assistant message, an image
path in tool output, or a file part. The reference resolves against the session
directory, symlinks are resolved before the boundary check, and only a regular,
non-empty png/jpeg/webp/gif inside that directory is served. A source outside it
is skipped rather than rejected, so a session may mention a path without
exposing it.

`GET /api/feed/cards/:cardId/media` answers `{ media: { path } }` or
`{ media: null }`; `GET /api/feed/cards/:cardId/media/file` serves the
validated bytes. Only a work card carries a session picture; another card
answers `404 unsupported-card-action`. They do not come from `/api/fs/raw`: that route resolves
against the caller's active project, and the feed page has none, so every
session picture would be rejected as outside the workspace. The runtime proves
the file sits inside the session's directory, and the file route only serves
what that lookup returned. The lookup is lazy, one message read per card in
front, cached per session and its `time.updated`. Media only decorates a
text-first card: a failed lookup or a broken image collapses it back to text
instead of an error.

A recording card replaces the picture with its own inline video and poster. Both
come from the server proxy routes above; the surface never receives a Supabase
URL. Autoplay is muted and starts only while the card is active, so a reader can
scroll past without sound. The sound button unmutes the active video and calls
`play()` again after the browser's muted-autoplay gate is released. A failed
video load drops the overlay and leaves the card readable as text.

## Comments

Every card carries a comment log of its own, with its own lifecycle. It lives
in the feed store as `feed_comments`, one row per comment with the `card_id` it
belongs to, so a card's thread is one lookup whatever the card carries. A user
row records the outcome: `asked` names the session the comment ran in and the
transcript message it became, `answered` names the stored reply. An assistant
row is a reply the feed wrote into the thread itself. Rows older than 30 days
leave, a card keeps its newest 60, and the table keeps 400 overall. Idea ids
are stable fingerprints of the source session and title, so a thread survives a
suggestion pass, and rows whose card left the feed wait for the day it comes
back, the way posts do.

The comment sheet is where a card is talked to, and every card can be. It shows
the card's log and nothing else, rendered as markdown: a comment is text the
reader scrolls, not a control panel. A comment is addressed by the card's own
id, and the session it runs in is the session behind the card:

- A **top-level comment** is read first. It may be **answered** by the feed
  (no session touch) or **asked** in the card's session when the reading
  plainly asks for work. On a work card the reply becomes a reply card in the
  feed; on a suggestion or a question it stays in that card's sheet. A
  delivered comment joins the log with its outcome; a failed one does not, so
  a retry cannot double it. An asked comment carries provenance in the sheet:
  a line naming the session it ran in, linked to that session. What the run
  produced reaches the card through its own lifecycle — a refreshed caption, a
  reply card, or nothing.
- The comment generator still reads the session's material when it answers:
  the intent reading picks how deep, and the answer folds in the session's
  recent work after a stored ask. That is context flowing into generated
  content, not a coupling of the two lifecycles.

`POST /api/feed/cards/:cardId/comments` takes `{ text }`. A
session whose newest record shows a turn in progress answers `409 feed-busy` on
the ask path; a failed message read counts as busy, because refusing is
recoverable and prompting a running turn is not. Posting clears the card's
thread and reply caches: their heads and recaps describe the previous turn. The
response carries `{ action: 'ask' }`, or `{ action: 'answer' }` with the
refreshed card list when the reply became a card.

`GET /api/feed/cards/:cardId/comments` returns the card's log oldest first,
each user comment carrying `askedIn` (the session it ran in, by id and title)
when the outcome was an ask, and `running` derived from the session's newest
records (a trailing user message, or an assistant record that has not finished)
via a bounded five-record probe. A failed probe reads as settled: it says
nothing about the log, which is intact. The sheet reads this once when it opens
and polls it while a turn runs.

A card that is gone from the feed answers `404 card-not-found` on any comment
route, and its log prunes away with it.

## Activity

Every small-model call the feed makes is one row in `feed_model_calls`, with
the exact prompt that left the process, the raw reply, the model OpenCode
resolved, how long the call took, and its status. A **group** is one
processing. `feed_model_call_groups` stores the summary key selected from the
calls' kinds and outcomes. The UI resolves that key through its English message
dictionary. Appending a call updates the stored key in the same transaction;
reads never rebuild it. Existing groups are backfilled once when the store
opens. A summary uses no model call and sends no additional data anywhere. The
surface lists groups and nests their call traces underneath:

- A comment's group id is the user comment's row id. Its reading (`intent`) and
  its reply (`answer`) share that group; the id is minted before the first call,
  so a failed model call still leaves an error row to open even though the
  comment itself was not added to the comment log. A failure before any model
  call leaves no trace row. A comment answered by a session run has only the
  intent call: the session's own model calls belong to that session.
- An update, a thread list, an ideas pass, a created card, and a delegation
  decision each get a group of their own. Delegation's gate and synthesis are
  two calls in one group; a gate that says no leaves a one-call group.
- A thread generation triggered inside a comment's answer keeps its own
  `threads` group. The comment group stays intent plus answer.

The trace is diagnostic and best effort. The wrapper hands its capture hook to
`generateSmallModelText`, which calls it with the joined prompt before the
request goes out, so a failed call still records what it tried to send. A store
failure logs and loses that row; the reply or error the caller was waiting for
is unaffected. The trace never reads a session or calls a model.

Rows leave after 30 days and the table keeps the newest 500 calls. Pruning runs
when a call is appended; a group can therefore be partially gone after the age
limit. The stored prompt and reply are the text the feed already sent to the
configured provider and got back; they stay on this machine in `feed.sqlite`.
When an older database has a `summary` column, opening the store derives
`summary_key` from the remaining calls and keeps that text only for groups whose
calls are already gone.

`GET /api/feed/activity?limit=&before=&kind=&cardId=` answers
`{ groups, nextCursor }`, newest first, without the prompt and reply bodies.
A `cardId` narrows the page to processings whose calls carry that card id;
an omitted id keeps the whole log. An id outside the card-id token pattern is
`400 feed-invalid-card`.
Each group carries its stored `summaryKey`, its call kinds, label, start time,
total duration, call count and aggregate status. For a comment processing it
also carries `subject`, the user's comment, and `detail`, a one-line excerpt of
the generated reply. Both come from the comment log, are linked by `answer_id`
or the next assistant row, and are empty once comments have been pruned. `limit` defaults to 50 and caps
at 100; `before` is the last group's id on the previous page; `kind` is one kind
or a comma-separated list of `update`, `threads`, `intent`, `answer`,
`ideas`, `authored`, `delegation-gate`, and `delegation-synthesis`. A group is
included when any of its calls matches. An unknown kind is `400 feed-invalid-kind`.

`GET /api/feed/activity/:groupId` answers `{ group, calls }` with the stored
`summaryKey`, the same comment `subject` and reply `detail` as the list, and
every call of that processing, oldest first, including `requestText`,
`responseText`, `errorCode`, and `errorMessage`. An id with no
rows is `404 trace-not-found`; an id that is not a URL-safe token is refused
before the store is read. `POST /api/feed/activity/clear?cardId=` deletes that
card's calls and the summaries left with no calls; without a card id it clears
the whole log. Both answer `{ cleared }`.

## Order

Cards are sorted by `updatedAt`, newest first. Work cards carry the session's
last activity. Questions, replies, ideas, and delegated cards carry their
creation time. Ties break on `createdAt`; work cards then lead side cards, and
cards in the same group keep their composition order. `orderCardsNewestFirst`
(`compose.js`, pure)
applies the display caps first: five questions, four replies, nine records. Work
cards are capped at forty during composition. Every card that made the cut
shares one flat order, and the surface renders the order it receives.

`feed-engagement.json` in the data dir keeps, per session, views, total dwell
time, opens, comments, skips and `lastAt`. `POST /api/feed/engagement` records a
batched list of tiny events; entries older than 60 days are pruned and the store
is capped at 2000 sessions. Nothing leaves the machine. These signals stay
stored and visible, but they have no effect on card position. A thumbs-down
records a `skip` and leaves the card visible in the current pass. A like is an
explicit positive signal stored in `feed_card_signals` in SQLite;
`POST /api/feed/cards/:cardId/like` with `{ liked: boolean }` sets or clears it.
Engagement is keyed by card id. Session cards keep their session id, so their
history is unchanged. Question and idea cards use their own ids, so their skip
feedback stays with those cards.

`GET /api/feed/cards` answers `{ cards, nextCursor, reset? }`. A request without
a cursor starts a new pass; a cursor names a pass and offset. Eight cards come
back per page. A malformed cursor is `400 feed-invalid-cursor`. A missing or
expired pass, or the cursor after the last card, starts a new pass and says
`reset: true`; the surface appends that page, so the feed keeps going. The pass
cache keeps 32 passes for thirty minutes. The surface caps loaded cards at 400
sections and rebuilds the newest-first order on refresh. Create, suggestion,
and answer responses also carry `nextCursor`, so the pass they rebuild can
continue.

## Generation

`POST /api/feed/cards/:cardId/update` serves the stored posts when the
newest is still current and posts a new one otherwise; `?force=1` posts a new
one regardless. Only a work card can post: a card without the capability
answers `404 unsupported-card-action`. The prompt carries the work unit (the goal objective, or the
session title when there is none), the project label, the previous post, and
the newest request and reply. The conversation read is context, not the
subject: a failed read degrades to the work unit alone instead of failing the
generation. The result is clamped to 400 characters and appended to the card's
history in the feed store. A failed write costs a new post later, never the
answer the caller is holding. The system prompt asks for a caption that
describes the work with no speaker: one sentence, under 20 words, plain and
easy to read at a glance. It opens with the reason to open the card, in the
reader's terms, and an open question stays a question. The failure "The feed
CSS now rebuilds for the moved ul, so snap scrolling and the action rail
return" is named and excluded: it reports CSS and a moved element instead of
what the reader gets. "I" and "we" are excluded, "your" is welcome. A posted
caption is never rewritten, so the prompt names it: the next post says what
changed since the previous one and does not repeat it. Status-report phrasing
("verified", "implemented", colon-then-list) and guesses stated as results are
named and excluded.

A local model server keeps one prompt cache per slot. Generating the update on
the session's own model would evict that cache and make the session's next turn
reprocess its whole history, so in that case the update defers with
`409 feed-deferred` and writes nothing. This is the rule session assist follows
(#3871). A different model on the same machine is still used.

The update and idea calls are deduplicated while in flight, so two
cards becoming visible never pay twice and two feed opens share one suggestion
pass. The answer and intent calls are per comment, synchronous, and not cached.

## Failures

A failed card list is a 502, never an empty 200: the surface must be able to
tell "nothing to show" from "we could not ask". Per-card failures stay on their
card. The update and idea routes pass the small-model status through
(404 no model, 409 deferred, 422, 503 unavailable) and fall back to 500
otherwise. The create route passes the same small-model statuses and refuses an
empty or overlong note with 400; a card that was stored but whose list read
failed answers the card alone with 200, so the reader does not retype it. A failed question snapshot or idea store read drops those cards and
leaves the work cards intact. A card the feed cannot reconcile into or read
from its own store answers `503 feed-store-unavailable`: without the store
there are no cards, so the feed says so instead of showing an empty one.

The surface tells three per-card states apart: `feed-deferred` is shown quietly
(the session's own turn still holds the model, and a retry now would only
repeat it); `small-model-unavailable` names the likely cause; and every other
failure is a plain failure. Both failing states offer a retry, because the
server derives "no small model" from the model list it can see at that moment,
which is also empty while an instance is still starting: a reload has been seen
to turn that answer into a generated card. A card that has not been reached
generates nothing and claims nothing. A failed suggestion pass is silent: the
surface keeps the cards it already had, or shows only work when there were none.

A card the feed does not hold answers `404 card-not-found`. A route the card
cannot serve, such as an update or a thread list on a suggestion, answers `404
unsupported-card-action`. The surface never sends those, because it renders
actions from the card's capabilities.

The update and idea calls run on demand. A feed left open
does nothing on its own. Opening the feed costs one suggestion call when the
six-hour cache is stale; a fresh cache costs a read. There is no startup scan,
no timer, and no backfill. A comment is served synchronously; no work is scheduled
by a comment.

## Surface

- `packages/web/feed.html` and `packages/web/src/feed-main.tsx` are the
  server-hosted entry point; `packages/feed/ui/renderFeedApp.tsx` mounts the
  app under the shared i18n, theme, and auth providers. The standalone app
  uses `packages/feed/ui/renderFeedDesktopApp.tsx` and passes its own feed
  fetcher and media resolver. There is no in-app button or row to open the
  feed.
- `packages/feed/ui/FeedApp.tsx` owns the scroller and one card component
  for every card. The surface is a single centered column capped at 9:16 of the
  viewport height, so wide windows get a phone-sized frame and narrow ones fill
  the screen. Cards fill that frame and the vertical scroller clips the
  horizontal axis, so long text cannot pan a card sideways. Each card renders
  one prose block: the title opens it, followed by what the card carries and
  the newest caption. Session names are inline links; there is no separate
  heading, kicker, or source row. The action rail stacks on the card's right
  edge in a fixed order: answer the form it carries, like the card, mark the
  card not interesting, comment (count under the icon), and post a new caption
  when it can. A thumbs-down records a skip and leaves the card visible. A
  work card's title links to its session, and an explicit Open session link
  stays in the same block. A recording card fills the frame with its video,
  starts it muted when it becomes active, and shows a sound button to unmute
  it. Every source session a record card names is its own inline link, so a
  delegated card with several weak sources does not fold them under the first
  one's href. Session access is a link, not a control. The comment badge
  counts comments. It calls the routes through `runtimeFetch`. It requests
  suggestions after the work cards settle, so a slow or missing small model
  never holds up the feed. The refreshed list replaces the view only while the
  reader is still at the first card; otherwise the stored suggestions join the
  next pass.
- The scroller appends the next page when the end comes into view. A failed page
  leaves the loaded cards in place and offers a retry above the bottom bar. The
  loaded list is capped at 400 sections. Refresh starts a new pass at the top.
  Pulling down from the top of the first card starts the same refresh as the
  header button; a pull from a card whose own content is scrolled stays with
  that content.
  An answered comment keeps the reader on the current card when it still exists;
  a created card keeps its focus behavior.
- The feed's bottom bar stays over the scroller in every state, with one
  centered create control and a retry when a page failed. Its height is the
  cards' bottom inset (`--feed-bottom-inset` on the page root), so card text,
  the media caption and the action rail clear it, including the safe area. The
  strip ignores pointer events, so swiping across it still scrolls; only the
  buttons take them. Keyboard paging skips text fields, so typing in a sheet
  never pages the feed.
- `packages/feed/ui/FeedCreateSheet.tsx` owns the creation sheet: one note,
  one create button, and the failure states. The note survives a failure. On
  success the surface takes the refreshed list and its cursor, invalidates any
  in-flight list response, and settles on the created card; without a rebuilt
  list it places the card itself.
- `packages/feed/ui/FeedCommentsSheet.tsx` owns the comments: a bottom
  sheet over the card with only the card's own log, rendered Reddit-style — an
  author line, the text as markdown through the chat's own engine, and an asked
  comment's provenance line linking to the session it ran in. A user comment
  also carries "How this was handled", which opens that comment's trace group.
  The sheet reuses the shared `MobileOverlayPanel` without a title; the comment
  icon is the affordance. Opening it reads the card's log once and polls while
  a turn runs. A comment on the card is read and may add a reply card to the
  feed.
- `packages/feed/ui/FeedActivitySheet.tsx` owns the activity log and the
  focused trace: the header pulse opens the active card's log, filters processing
  groups by call family, pages them, and clears that card's activity after
  confirmation. Groups sit on
  a horizontal timeline that scrolls with snap points and arrow controls, with a
  date marker at the start of each local day and an icon node per call family.
  Each node carries the natural-language summary for its stored key, its time,
  duration, call count, subject, and outcome. Opening a node reads the full
  prompts and replies on demand. `FeedTraceView.tsx` nests each call's details under that
  summary, folded away and copyable. The activity sheet is a bottom sheet over
  whatever opened it, so a comment's trace returns to the comment sheet.
- `packages/feed/ui/FeedMarkdown.tsx` owns the rendering: the chat's own
  markdown pipeline, with session links navigating into that session and
  external links opening in a new tab.
- `packages/feed/ui/FeedCommentComposer.tsx` owns the composer: one text
  field and one send.
- The feed is not reached from the app's chrome. It lives at `feed.html` next
  to the main app's entry on every OpenChamber server. Opening it on a given
  server authenticates against that server's session as usual. The separate
  Feed desktop app pairs with a chosen server and keeps its client token in
  the OS keychain. There is no feed button in the desktop or web sidebar and
  no row in the phone's sessions drawer. VS Code has no feed surface, because
  its build ships none.
- Tapping a thread opens `index.html?session=<id>`, which the main app router
  already reads, so the link holds in dev, packaged, and desktop builds.

Legacy metadata written before OpenChamber 2.0.15 is not overlaid when sessions
come straight from OpenCode; the migration is a startup sweep. A feed card for
such a session shows its title until the migration runs. Posts written by a
build before the feed store are imported into `feed.sqlite` on the card's
first reconcile or generation, and the session's metadata is left untouched.
This is accepted.

## Boundary

The feed sends the same data class as session assist and the small model: the
user's own session text, to the provider the user configured. Idea generation
also sends the titles of issues already linked to those sessions. Answer
reading and reply generation send only the card and the related sessions the
comment needs, from the feed's own local material. It adds no new way in and no
new provider, and reads no issue body from GitHub, GitLab or Linear. Question
cards stay on this machine. It is gated by the same `/api` auth and tunnel guard
as every other feature route, installed before the feature routes.

The delegator rides the same chain: the exchange text it reads goes to the
Small Model provider, nowhere else, and the cards it writes stay in the local
feed store. It adds no listener that accepts connections; it subscribes to the
event hub the server already runs. The reader's note rides it too: the text the
reader typed in the creation sheet goes to the Small Model provider and the
card it returns stays in the local record store, exactly like a comment or a
generated update.

The activity trace adds no egress. It keeps the prompt the feed already sent
and the reply it already received in the local `feed.sqlite`, and the viewer
only reads them back over the same authenticated `/api` routes. Clearing the
log deletes those rows; it does not touch cards, comments, sessions, or
anything the provider holds.
