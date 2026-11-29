const SINGLE_CALL_SUMMARY_KEYS = {
  update: 'feed.activity.summary.update',
  threads: 'feed.activity.summary.threads',
  intent: 'feed.activity.summary.intent',
  answer: 'feed.activity.summary.answer',
  ideas: 'feed.activity.summary.ideas',
  authored: 'feed.activity.summary.authored',
  'card-project': 'feed.activity.summary.cardProject',
  'card-selection': 'feed.activity.summary.cardSelection',
  'delegation-gate': 'feed.activity.summary.delegationGate',
  'delegation-synthesis': 'feed.activity.summary.delegationSynthesis',
};

const isOk = (call) => call.status === 'ok';

/** A stable summary key derived from the stored calls in one processing group. */
export const summarizeModelCallGroup = (calls) => {
  const kinds = calls.map((call) => call.kind);
  if (kinds.length === 2 && kinds[0] === 'intent' && kinds[1] === 'answer') {
    if (!isOk(calls[0])) return 'feed.activity.summary.commentIntentFailed';
    return isOk(calls[1])
      ? 'feed.activity.summary.commentAnswered'
      : 'feed.activity.summary.commentAnswerFailed';
  }
  if (kinds.length === 2 && kinds[0] === 'delegation-gate' && kinds[1] === 'delegation-synthesis') {
    if (!isOk(calls[0])) return 'feed.activity.summary.delegationGateFailed';
    return isOk(calls[1])
      ? 'feed.activity.summary.delegationWritten'
      : 'feed.activity.summary.delegationWriteFailed';
  }

  if (calls.length === 1) {
    const prefix = SINGLE_CALL_SUMMARY_KEYS[calls[0].kind];
    if (prefix) return `${prefix}.${isOk(calls[0]) ? 'success' : 'failure'}`;
  }

  return calls.every(isOk)
    ? 'feed.activity.summary.genericSuccess'
    : 'feed.activity.summary.genericFailure';
};
