// The feed's model-call trace. Every small-model call the feed makes is one
// row: the exact prompt that left the process, the raw reply, the model, and
// how long it took. A group is one processing: a comment's reading and answer,
// one update, one delegation decision. The trace is diagnostic and best
// effort; a store failure loses evidence, never a reply.

import { asNonEmptyString, isString } from './guards.js';

/** The calls the feed makes. Routes validate filters against this set. */
const FEED_MODEL_CALL_KINDS = Object.freeze([
  'update',
  'threads',
  'intent',
  'answer',
  'ideas',
  'authored',
  'card-project',
  'card-selection',
  'delegation-gate',
  'delegation-synthesis',
]);

const KIND_SET = new Set(FEED_MODEL_CALL_KINDS);

export const isFeedModelCallKind = (kind) => KIND_SET.has(kind);

const isAbort = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';

const errorCodeFor = (error) => {
  if (isAbort(error)) return 'aborted';
  return asNonEmptyString(error?.code) ?? 'feed-call-failed';
};

const errorMessageFor = (error) => asNonEmptyString(error?.message) ?? 'the model call failed';

/**
 * Runs one feed model call and keeps what it sent and what came back. The
 * caller receives the exact joined prompt through the small-model `onRequest`
 * hook, before the request goes out, so a failed call still records its prompt.
 *
 * A missing store, an unknown kind, or a store write failure leaves the call
 * untouched. Only the model call's own failure reaches the caller.
 */
export const recordModelCall = async ({
  store,
  kind,
  groupId,
  cardId = '',
  sessionId = '',
  commentId = '',
  label = '',
  now = () => Date.now(),
}, run) => {
  const traceable = Boolean(store?.appendModelCall)
    && KIND_SET.has(kind)
    && Boolean(asNonEmptyString(groupId));

  let requestText = '';
  const captureRequest = (text) => {
    if (isString(text)) requestText = String(text);
  };

  if (!traceable) return run(captureRequest);

  const startedAt = now();
  const write = (fields) => {
    try {
      store.appendModelCall({
        groupId,
        kind,
        cardId,
        sessionId,
        commentId,
        label,
        startedAt,
        durationMs: Math.max(0, now() - startedAt),
        ...fields,
      });
    } catch (error) {
      // The reply is already paid for. Losing its trace must not lose the reply.
      console.warn('[feed] could not store the model call:', error?.message ?? error);
    }
  };

  try {
    const result = await run(captureRequest);
    write({
      status: 'ok',
      requestText,
      responseText: asNonEmptyString(result?.text) ?? '',
      providerID: asNonEmptyString(result?.providerID) ?? '',
      modelID: asNonEmptyString(result?.modelID) ?? '',
      source: asNonEmptyString(result?.source) ?? '',
      inputTruncated: result?.inputTruncated === true,
    });
    return result;
  } catch (error) {
    write({
      status: 'error',
      requestText,
      errorCode: errorCodeFor(error),
      errorMessage: errorMessageFor(error),
    });
    throw error;
  }
};
