import type { FeedActivityKind } from './feedData';
import type { I18nKey } from '@openchamber/ui/lib/i18n';

const KIND_LABEL_KEYS = {
  update: 'feed.activity.kind.update',
  threads: 'feed.activity.kind.threads',
  intent: 'feed.activity.kind.intent',
  answer: 'feed.activity.kind.answer',
  ideas: 'feed.activity.kind.ideas',
  authored: 'feed.activity.kind.authored',
  'card-project': 'feed.activity.kind.cardProject',
  'card-selection': 'feed.activity.kind.cardSelection',
  'delegation-gate': 'feed.activity.kind.delegationGate',
  'delegation-synthesis': 'feed.activity.kind.delegationSynthesis',
} as const satisfies Record<FeedActivityKind, I18nKey>;

/** The English copy key for one kind of feed model call. */
export const feedActivityKindKey = (kind: FeedActivityKind): I18nKey => KIND_LABEL_KEYS[kind];
