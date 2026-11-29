import React from 'react';

import { Icon } from '@openchamber/ui/components/icon/Icon';
import { Button } from '@openchamber/ui/components/ui/button';
import { useI18n } from '@openchamber/ui/lib/i18n';
import type { I18nKey } from '@openchamber/ui/lib/i18n';
import { runtimeFetch } from '@openchamber/ui/lib/runtime-fetch';
import { sessionGoalStatusColor, sessionGoalStatusLabelKey } from '@openchamber/ui/lib/sessionGoalPresentation';
import type { SessionGoalStatus } from '@openchamber/ui/lib/sessionGoalMetadata';
import { cn } from '@openchamber/ui/lib/utils';
import {
  FeedRequestError,
  generateFeedIdeas,
  readFeedCards,
  readFeedMedia,
  readFeedPosts,
  recordFeedEngagement,
  setFeedCardLiked,
  type FeedCard,
  type FeedCardPage,
  type FeedFetcher,
  type FeedPost,
} from './feedData';
import { feedBackTarget, feedSessionHref } from '@openchamber/ui/lib/feedSurface';
import { getRuntimeUrlResolver } from '@openchamber/ui/lib/runtime-url';
import type { FeedCardCreated } from './feedData';
import { FeedActivitySheet } from './FeedActivitySheet';
import { FeedCommentsSheet } from './FeedCommentsSheet';
import { FeedCreateSheet } from './FeedCreateSheet';
import { FeedSelectionFeedback } from './FeedSelectionFeedback';
import { usePullToRefresh } from './usePullToRefresh';

const SESSION_GOAL_STATUSES: readonly SessionGoalStatus[] = ['active', 'paused', 'blocked', 'budgetLimited', 'complete'];

/** The wire carries any string; only the statuses the app knows get a chip. */
const isSessionGoalStatus = (value: string): value is SessionGoalStatus =>
  SESSION_GOAL_STATUSES.some((status) => status === value);

type PostsState = { phase: 'loading' | 'ready' | 'deferred' | 'noModel' | 'failed'; posts: FeedPost[] };

/** The server's code for a project with no small model, so retrying cannot help. */
const SMALL_MODEL_UNAVAILABLE = 'small-model-unavailable';

const UPDATE_PLACEHOLDER_CLASS = 'text-base leading-relaxed text-muted-foreground';

/** Browser-readable URLs for a card's media. A standalone shell supplies its own. */
const runtimeMediaFileSrc = (cardId: string): string =>
  getRuntimeUrlResolver().authenticatedAsset(`/api/feed/cards/${encodeURIComponent(cardId)}/media/file`);
const runtimeMediaVideoSrc = (cardId: string): string =>
  getRuntimeUrlResolver().authenticatedAsset(`/api/feed/cards/${encodeURIComponent(cardId)}/media/video`);
const runtimeMediaPosterSrc = (cardId: string): string =>
  getRuntimeUrlResolver().authenticatedAsset(`/api/feed/cards/${encodeURIComponent(cardId)}/media/poster`);

/** A cap on loaded cards so the DOM cannot grow without bound. */
const MAX_LOADED_CARDS = 400;

/**
 * Below this, a caption is never "long" even if the measurement says so: the
 * fallback keeps the affordance honest where layout cannot be measured.
 */
const CAPTION_CHAR_FLOOR = 120;

const KICKER_ICONS = {
  'feed.idea.kicker': 'lightbulb',
  'feed.question.kicker': 'question',
  'feed.answer.kicker': 'chat-3',
  'feed.delegated.kicker': 'star',
  'feed.authored.kicker': 'sticky-note',
  'feed.recording.kicker': 'file-video',
} as const;

const SOURCE_KEYS = {
  'feed.idea.kicker': 'feed.idea.source',
  'feed.question.kicker': 'feed.question.source',
  'feed.answer.kicker': 'feed.answer.source',
  'feed.delegated.kicker': 'feed.delegated.source',
  'feed.authored.kicker': 'feed.authored.source',
} as const satisfies Record<string, I18nKey>;

function GoalChip({ status }: { status: string }) {
  const { t } = useI18n();
  if (!isSessionGoalStatus(status)) return null;
  // SAFETY: sessionGoalStatusLabelKey holds an i18n key for every SessionGoalStatus.
  const label = t(sessionGoalStatusLabelKey[status] as never);
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium" style={{ color: sessionGoalStatusColor[status] }}>
      <Icon name="target" className="size-3.5 shrink-0" />
      {label}
    </span>
  );
}

function PostsBlock({ state, onRetry, overlay = false }: { state: PostsState | undefined; onRetry: () => void; overlay?: boolean }) {
  const { t, locale } = useI18n();
  const bodyRef = React.useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = React.useState(false);
  const [canExpand, setCanExpand] = React.useState(false);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  // Posts are chronological; the newest one is the caption on the card, and
  // the ones before it stay readable behind it.
  const latest = state?.phase === 'ready' ? state.posts[state.posts.length - 1] : undefined;
  const earlierPosts = state?.phase === 'ready' ? state.posts.slice(0, -1) : [];
  const captionText = latest?.text ?? '';

  const postTimeFormat = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    [locale],
  );

  // A new post is a different caption: collapse it again.
  React.useEffect(() => {
    setExpanded(false);
    setCanExpand(false);
  }, [captionText]);

  // Measure while collapsed. The character floor covers engines that report no
  // overflow for a clamped paragraph (and the test DOM, which has no layout).
  React.useEffect(() => {
    if (!overlay || expanded || canExpand || !captionText) return;
    if (captionText.length >= CAPTION_CHAR_FLOOR) {
      setCanExpand(true);
      return;
    }
    const element = bodyRef.current;
    if (element && element.scrollHeight > element.clientHeight + 1) setCanExpand(true);
  }, [overlay, expanded, canExpand, captionText]);

  const placeholderClass = overlay
    ? 'text-base leading-relaxed text-white/75 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.55)]'
    : UPDATE_PLACEHOLDER_CLASS;
  const bodyClass = overlay
    ? 'text-sm leading-relaxed text-white/85 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.6)]'
    : 'text-base leading-relaxed text-foreground';
  // A card that has not been reached yet has nothing to say: claiming it is
  // "writing" would describe work nobody asked for.
  if (!state) return null;
  if (state.phase === 'loading') {
    return <p className={cn(placeholderClass, 'animate-pulse')}>{t('feed.update.loading')}</p>;
  }
  if (state.phase === 'deferred') {
    return <p className={placeholderClass}>{t('feed.update.deferred')}</p>;
  }
  if (state.phase === 'failed' || state.phase === 'noModel') {
    // The server answers "no small model" from the model list it can see right
    // now, which is also empty while an instance is still starting. The
    // message names the likely cause; the retry covers the transient case.
    const noModel = state.phase === 'noModel';
    return (
      <div className="flex flex-col items-start gap-2">
        <p className={noModel ? placeholderClass : (overlay ? 'text-base leading-relaxed text-white/95 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.6)]' : 'text-base leading-relaxed text-[var(--error-text)]')}>
          {noModel ? t('feed.smallModelMissing') : t('feed.update.failed')}
        </p>
        <Button variant="secondary" size="sm" onClick={onRetry}>{t('feed.retry')}</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <p ref={bodyRef} className={cn(bodyClass, overlay && !expanded && 'line-clamp-2')}>{captionText}</p>
      {overlay && canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="text-xs font-medium text-white/70 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          {expanded ? t('feed.caption.less') : t('feed.caption.more')}
        </button>
      ) : null}
      {earlierPosts.length > 0 ? (
        <div className="flex flex-col items-start gap-2">
          <button
            type="button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((current) => !current)}
            className={cn(
              'text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
              overlay
                ? 'text-white/70 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)] hover:text-white'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t('feed.posts.earlier', { count: earlierPosts.length })}
          </button>
          {historyOpen ? earlierPosts.map((post) => (
            <div key={post.id} className="flex flex-col items-start gap-0.5">
              <span className={cn('text-xs', overlay ? 'text-white/60 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)]' : 'text-muted-foreground/70')}>
                {postTimeFormat.format(new Date(post.generatedAt))}
              </span>
              <p className={cn('text-sm leading-relaxed', overlay ? 'text-white/85 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.6)]' : 'text-muted-foreground')}>
                {post.text}
              </p>
            </div>
          )) : null}
        </div>
      ) : null}
    </div>
  );
}

function CardSection({ card, index, count, rail, children }: {
  card: FeedCard;
  index: number;
  count: number;
  rail: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section
      data-feed-card={card.id}
      aria-label={t('feed.position', { index: index + 1, count })}
      className="relative h-full snap-start snap-always"
    >
      {rail}
      <div className="flex h-full flex-col overflow-y-auto overscroll-contain px-6 pb-[calc(var(--feed-bottom-inset)+1rem)] pt-20">
        <div className="mx-auto my-auto flex w-full max-w-xl flex-col gap-4 pe-14">
          {children}
        </div>
      </div>
    </section>
  );
}

function CardKicker({ icon, children }: { icon: 'lightbulb' | 'question' | 'chat-3' | 'star' | 'sticky-note' | 'file-video'; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
      <Icon name={icon} className="size-3.5 shrink-0" />
      {children}
    </span>
  );
}

/**
 * The headline every card shares: its label, its title, and whichever facets it
 * carries. The source line names the session behind the card; a work card
 * already carries that title, so it shows its project instead.
 */
function CardHeadline({ card, overlay, onOpenSession, fetcher }: {
  card: FeedCard;
  overlay: boolean;
  onOpenSession: () => void;
  fetcher: FeedFetcher;
}) {
  const { t } = useI18n();
  const title = card.title || card.goal?.objectiveExcerpt || card.sessionTitle || card.directoryLabel;
  // SAFETY: the server only sends the kicker keys this surface knows.
  const sourceKey = card.labelKey
    ? (SOURCE_KEYS[card.labelKey as keyof typeof SOURCE_KEYS] ?? 'feed.idea.source')
    : null;
  // Each session the card names gets its own link. A delegated card can carry
  // several weak sources; joining them under the first source's href would make
  // the others look reachable when they are not.
  const sources = (card.sources ?? []).filter((source) => source.sessionId && source.title);
  const sourceItems = sources.length > 0
    ? sources
    : card.sessionId && card.sessionTitle
      ? [{ sessionId: card.sessionId, title: card.sessionTitle }]
      : [];
  const bodyText = card.body ?? (card.formId ? t('feed.question.body') : null);
  const faintClass = overlay
    ? 'text-white/75 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)]'
    : 'text-muted-foreground';
  // The session behind the card is reached through the headline and, on a work
  // card, an explicit link on the project line. Cards with no session behind
  // them render as plain text.
  const sessionHref = card.sessionId ? feedSessionHref(card.sessionId) : null;
  const linkClass = overlay
    ? 'hover:underline decoration-white/40 underline-offset-2'
    : 'hover:underline underline-offset-2';
  return (
    <div className="flex flex-col gap-2">
      {card.labelKey ? (
        // SAFETY: the server only sends the kicker keys this surface knows.
        <CardKicker icon={KICKER_ICONS[card.labelKey as keyof typeof KICKER_ICONS] ?? 'chat-3'}>{t(card.labelKey as never)}</CardKicker>
      ) : null}
      {card.goal ? <GoalChip status={card.goal.status} /> : null}
      {sessionHref ? (
        <a href={sessionHref} onClick={onOpenSession}>
          <h1 dir="auto" className={cn('font-semibold leading-snug', linkClass, overlay ? 'text-lg text-white [text-shadow:0_1px_3px_rgb(0_0_0_/_0.55)]' : 'text-xl text-foreground')}>{title}</h1>
        </a>
      ) : (
        <h1 dir="auto" className={cn('font-semibold leading-snug', overlay ? 'text-lg text-white [text-shadow:0_1px_3px_rgb(0_0_0_/_0.55)]' : 'text-xl text-foreground')}>{title}</h1>
      )}
      {card.goal?.objectiveExcerpt && card.goal.objectiveExcerpt !== title ? (
        <p className={cn('text-sm', overlay ? 'text-white/85 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)]' : 'text-muted-foreground')}>{card.goal.objectiveExcerpt}</p>
      ) : null}
      {card.answeredComment ? (
        <p dir="auto" className={cn('text-sm italic leading-relaxed', faintClass)}>{card.answeredComment}</p>
      ) : null}
      {bodyText ? (
        <p dir="auto" className={cn('text-base leading-relaxed', overlay ? 'text-white/85 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)]' : 'text-foreground')}>{bodyText}</p>
      ) : null}
      {sourceKey && sourceItems.length > 0 ? (
        <p dir="auto" className={cn('text-xs', faintClass)}>
          {/* SAFETY: the source keys pair with the kicker keys the server sends. */}
          {sourceItems.map((source, sourceIndex) => (
            <React.Fragment key={source.sessionId}>
              {sourceIndex > 0 ? <span> · </span> : null}
              <a href={feedSessionHref(source.sessionId)} onClick={onOpenSession} className={linkClass}>
                {t(sourceKey, { title: source.title })}
              </a>
            </React.Fragment>
          ))}
          {card.issue ? <span className="ms-1">· {card.issue.identifier || card.issue.title}</span> : null}
        </p>
      ) : null}
      {!sourceKey && (card.directoryLabel || sessionHref) ? (
        <p className={cn('text-xs', faintClass)}>
          {card.directoryLabel}
          {card.directoryLabel && sessionHref ? <span> · </span> : null}
          {sessionHref ? (
            <a href={sessionHref} onClick={onOpenSession} className={linkClass}>
              {t('feed.card.open')}
            </a>
          ) : null}
        </p>
      ) : null}
      {sourceKey && sourceItems.length === 0 && card.directoryLabel ? (
        <p className={cn('text-xs', faintClass)}>{card.directoryLabel}</p>
      ) : null}
      {card.selection ? (
        <FeedSelectionFeedback
          cardId={card.id}
          selection={card.selection}
          fetcher={fetcher}
          overlay={overlay}
        />
      ) : null}
    </div>
  );
}

/**
 * The action rail every card shares, stacked on the card's right edge like the
 * short-video feeds: answer the form it carries, mark it not interesting,
 * comment on it, or post a new caption when it can. The session itself is
 * reached through the headline link, not the rail.
 */
function CardRail({ card, overlay, liked, downvoted, onLike, onDownvote, onOpenSession, onOpenComments, onNewPost }: {
  card: FeedCard;
  overlay: boolean;
  liked: boolean;
  downvoted: boolean;
  onLike: () => void;
  onDownvote: () => void;
  onOpenSession: () => void;
  onOpenComments: () => void;
  onNewPost: () => void;
}) {
  const { t } = useI18n();
  const circle = overlay
    ? 'flex size-11 items-center justify-center rounded-full border border-white/25 bg-black/45 text-white backdrop-blur-sm hover:bg-black/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60'
    : 'flex size-11 items-center justify-center rounded-full border border-border/60 bg-muted/70 text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const count = overlay ? 'text-xs font-medium text-white' : 'text-xs font-medium text-muted-foreground';
  const item = 'flex flex-col items-center gap-1';
  return (
    <div className={cn('absolute end-2 bottom-[calc(var(--feed-bottom-inset)+0.5rem)] z-10 flex flex-col items-center gap-4 sm:end-4')}>
      {card.formId ? (
        <a href={feedSessionHref(card.sessionId)} onClick={onOpenSession} aria-label={t('feed.question.answer')} className={cn(item, 'no-underline')}>
          <span className={circle}><Icon name="question" className="size-5" /></span>
        </a>
      ) : null}
      <div className={item}>
        <button
          type="button"
          onClick={onLike}
          aria-label={t('feed.card.feedback.like')}
          aria-pressed={liked}
          className={cn(circle, 'aria-pressed:bg-interactive-selection aria-pressed:text-interactive-selection-foreground')}
        >
          <Icon name="heart" className="size-5" />
        </button>
      </div>
      <div className={item}>
        <button
          type="button"
          onClick={onDownvote}
          aria-label={t('feed.card.feedback.downvote')}
          aria-pressed={downvoted}
          className={cn(circle, 'aria-pressed:bg-interactive-selection aria-pressed:text-interactive-selection-foreground')}
        >
          <Icon name="thumb-down" className="size-5" />
        </button>
      </div>
      <div className={item}>
        <button
          type="button"
          onClick={onOpenComments}
          aria-label={t('feed.comments.open', { count: card.commentCount })}
          className={circle}
        >
          <Icon name="chat-3" className="size-5" />
        </button>
        {card.commentCount > 0 ? <span className={count}>{card.commentCount}</span> : null}
      </div>
      {card.canPost ? (
        <div className={item}>
          <button
            type="button"
            onClick={onNewPost}
            aria-label={t('feed.update.refresh')}
            className={circle}
          >
            <Icon name="refresh" className="size-5" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

type FeedCardViewProps = {
  card: FeedCard;
  index: number;
  count: number;
  posts: PostsState | undefined;
  media: string | null | undefined;
  active: boolean;
  onRetryPosts: () => void;
  onNewPost: () => void;
  onOpenComments: (card: FeedCard) => void;
  onLike: (card: FeedCard, liked: boolean) => void;
  onDownvote: (card: FeedCard) => void;
  onOpenSession: () => void;
  fetcher: FeedFetcher;
  mediaFileSrc: (cardId: string) => string;
  mediaVideoSrc: (cardId: string) => string | null;
  mediaPosterSrc: (cardId: string) => string | null;
};

function FeedCardView({
  card, index, count, posts, media, active, onRetryPosts, onNewPost, onOpenComments,
  onLike, onDownvote, onOpenSession, fetcher, mediaFileSrc, mediaVideoSrc, mediaPosterSrc,
}: FeedCardViewProps) {
  const { t } = useI18n();
  const [liked, setLiked] = React.useState(card.liked === true);
  const [downvoted, setDownvoted] = React.useState(false);
  React.useEffect(() => {
    setLiked(card.liked === true);
  }, [card.id, card.liked]);
  const handleLike = () => {
    const next = !liked;
    setLiked(next);
    onLike(card, next);
  };
  const handleDownvote = () => {
    if (downvoted) return;
    setDownvoted(true);
    onDownvote(card);
  };
  // A failed load must drop the whole overlay layout, not leave a dark panel
  // with a caption over nothing.
  const [mediaFailed, setMediaFailed] = React.useState(false);
  const videoSrc = card.canPlayVideo ? mediaVideoSrc(card.id) : null;
  const videoMode = Boolean(videoSrc) && !mediaFailed;
  const overlay = (videoMode || (card.canShowMedia && Boolean(media))) && !mediaFailed;
  const title = card.title || card.goal?.objectiveExcerpt || card.sessionTitle || card.directoryLabel;
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const [muted, setMuted] = React.useState(true);

  React.useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    if (active && videoMode) {
      const playing = element.play();
      if (playing) void playing.catch(() => {});
    } else {
      element.pause();
    }
  }, [active, videoMode]);

  const toggleSound = () => {
    const next = !muted;
    setMuted(next);
    const element = videoRef.current;
    if (!element) return;
    element.muted = next;
    if (!next) {
      const playing = element.play();
      if (playing) void playing.catch(() => {});
    }
  };

  const rail = (
    <CardRail
      card={card}
      overlay={overlay}
      liked={liked}
      downvoted={downvoted}
      onLike={handleLike}
      onDownvote={handleDownvote}
      onOpenSession={onOpenSession}
      onOpenComments={() => onOpenComments(card)}
      onNewPost={onNewPost}
    />
  );

  if (overlay) {
    return (
      <section
        data-feed-card={card.id}
        aria-label={t('feed.position', { index: index + 1, count })}
        className="relative h-full snap-start snap-always"
      >
        {/* The media is the card, edge to edge; the caption sits on it. */}
        {videoSrc ? (
          <video
            ref={videoRef}
            src={videoSrc}
            poster={mediaPosterSrc(card.id) ?? undefined}
            aria-label={t('feed.media.videoLabel', { title })}
            autoPlay={active}
            muted={muted}
            loop
            playsInline
            preload="metadata"
            onError={() => setMediaFailed(true)}
            className="absolute inset-0 h-full w-full object-cover"
          />
        ) : (
          <img
            src={mediaFileSrc(card.id)}
            alt={t('feed.media.alt', { title })}
            loading="lazy"
            onError={() => setMediaFailed(true)}
            className="absolute inset-0 h-full w-full object-cover"
          />
        )}
        {videoMode ? (
          <button
            type="button"
            onClick={toggleSound}
            aria-label={t(muted ? 'feed.media.mute' : 'feed.media.unmute')}
            aria-pressed={!muted}
            className="absolute bottom-[calc(var(--feed-bottom-inset)+5.5rem)] start-6 z-10 rounded-full bg-background/70 p-2 text-foreground backdrop-blur"
          >
            <Icon name={muted ? 'volume-mute' : 'volume-up'} className="size-5" />
          </button>
        ) : null}
        {/* The action rail sits on the right edge, over the picture, clear of
            the caption text. */}
        <CardRail
          card={card}
          overlay
          liked={liked}
          downvoted={downvoted}
          onLike={handleLike}
          onDownvote={handleDownvote}
          onOpenSession={onOpenSession}
          onOpenComments={() => onOpenComments(card)}
          onNewPost={onNewPost}
        />
        {/* The picture stays clear: the only shade is the header's own wash and
            a soft shadow that hugs the caption instead of greying the card. */}
        <div className="absolute inset-x-0 bottom-0 mx-auto w-full max-w-xl">
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 -top-16 bg-gradient-to-t from-black/85 via-black/55 to-transparent"
            aria-hidden="true"
          />
          {/* The headline and the caption stay put; only a long caption scrolls
              between them, so reading it never pushes them off the card. The
              action rail sits on the right edge, clear of the text. */}
          <div className="relative flex max-h-[72%] min-h-0 flex-col gap-3 ps-6 pe-16 pb-[calc(var(--feed-bottom-inset)+1rem)]">
            <div className="shrink-0"><CardHeadline card={card} overlay onOpenSession={onOpenSession} fetcher={fetcher} /></div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <PostsBlock state={posts} onRetry={onRetryPosts} overlay />
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <CardSection card={card} index={index} count={count} rail={rail}>
      <CardHeadline card={card} overlay={false} onOpenSession={onOpenSession} fetcher={fetcher} />
      {card.canPost ? <PostsBlock state={posts} onRetry={onRetryPosts} overlay={false} /> : null}
    </CardSection>
  );
}

type FeedAppProps = {
  fetcher?: FeedFetcher;
  mediaFileSrc?: (cardId: string) => string;
  mediaVideoSrc?: (cardId: string) => string | null;
  mediaPosterSrc?: (cardId: string) => string | null;
};

export function FeedApp({
  fetcher = runtimeFetch,
  mediaFileSrc = runtimeMediaFileSrc,
  mediaVideoSrc = runtimeMediaVideoSrc,
  mediaPosterSrc = runtimeMediaPosterSrc,
}: FeedAppProps) {
  const { t, direction } = useI18n();
  const scrollerRef = React.useRef<HTMLDivElement>(null);
  const pullIndicatorRef = React.useRef<HTMLDivElement>(null);

  const [cards, setCards] = React.useState<FeedCard[] | null>(null);
  const [listLoading, setListLoading] = React.useState(true);
  const [listFailed, setListFailed] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [updates, setUpdates] = React.useState<Record<string, PostsState>>({});
  const [media, setMedia] = React.useState<Record<string, string | null>>({});
  const [commentsCard, setCommentsCard] = React.useState<FeedCard | null>(null);
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = React.useState(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [activityOpen, setActivityOpen] = React.useState(false);
  const [pendingCardId, setPendingCardId] = React.useState<string | null>(null);

  const startedUpdates = React.useRef<Set<string>>(new Set());
  const startedThreads = React.useRef<Set<string>>(new Set());
  const startedMedia = React.useRef<Set<string>>(new Set());
  const downvotedCardIdsRef = React.useRef<Set<string>>(new Set());
  const loadSequence = React.useRef(0);
  const loadingMoreRef = React.useRef(false);
  const activeIndexRef = React.useRef(0);
  const activeCardIdRef = React.useRef<string | null>(null);

  const cardCount = cards?.length ?? 0;
  const activeCard = cards && cards.length > 0
    ? cards[Math.min(activeIndex, cards.length - 1)]
    : null;
  // The header floats over the picture when the card in front has one, so the
  // controls stay legible instead of sitting in theme colors on a photo.
  const headerOverlay = Boolean(activeCard && (media[activeCard.id] || activeCard.canPlayVideo));

  React.useEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);

  React.useEffect(() => {
    activeCardIdRef.current = activeCard?.id ?? null;
  }, [activeCard?.id]);

  React.useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, cardCount - 1)));
  }, [cardCount]);

  React.useEffect(() => {
    if (cardCount >= MAX_LOADED_CARDS) setNextCursor(null);
  }, [cardCount]);

  const ensureUpdate = React.useCallback((card: FeedCard) => {
    if (!card.canPost) return;
    const cardId = card.id;
    if (startedUpdates.current.has(cardId)) return;
    startedUpdates.current.add(cardId);
    if (card.latestFresh && card.posts.length > 0) {
      setUpdates((prev) => ({ ...prev, [cardId]: { phase: 'ready', posts: card.posts } }));
      return;
    }
    setUpdates((prev) => ({ ...prev, [cardId]: { phase: 'loading', posts: [] } }));
    void readFeedPosts(fetcher, card.sessionId).then(
      (posts) => setUpdates((prev) => ({ ...prev, [cardId]: { phase: 'ready', posts } })),
      (error) => {
        const code = error instanceof FeedRequestError ? error.code : '';
        const phase = code === 'feed-deferred'
          ? 'deferred'
          : code === SMALL_MODEL_UNAVAILABLE
            ? 'noModel'
            : 'failed';
        setUpdates((prev) => ({ ...prev, [cardId]: { phase, posts: [] } }));
      },
    );
  }, [fetcher]);

  const ensureMedia = React.useCallback((card: FeedCard) => {
    if (!card.canShowMedia) return;
    const cardId = card.id;
    if (startedMedia.current.has(cardId)) return;
    startedMedia.current.add(cardId);
    void readFeedMedia(fetcher, cardId).then(
      (path) => setMedia((prev) => ({ ...prev, [cardId]: path })),
      () => setMedia((prev) => ({ ...prev, [cardId]: null })),
    );
  }, [fetcher]);

  const loadCards = React.useCallback(async () => {
    const sequence = loadSequence.current + 1;
    loadSequence.current = sequence;
    startedUpdates.current = new Set();
    startedThreads.current = new Set();
    startedMedia.current = new Set();
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreFailed(false);
    setListLoading(true);
    setListFailed(false);
    try {
      const page = await readFeedCards(fetcher);
      if (sequence !== loadSequence.current) return;
      setCards(page.cards);
      setNextCursor(page.nextCursor);
      setActiveIndex(0);
      activeIndexRef.current = 0;
      // Suggestions are a second, slower request: the work cards must appear
      // even when the small model is busy or missing. They replace the view
      // only while the reader is still at the first card; otherwise the stored
      // suggestions join the next pass.
      void generateFeedIdeas(fetcher).then(
        (ideas) => {
          if (sequence !== loadSequence.current) return;
          if (activeIndexRef.current !== 0) return;
          setCards(ideas.cards);
          setNextCursor(ideas.nextCursor);
        },
        () => {},
      );
    } catch {
      if (sequence !== loadSequence.current) return;
      setCards(null);
      setNextCursor(null);
      setListFailed(true);
    } finally {
      if (sequence === loadSequence.current) setListLoading(false);
    }
  }, [fetcher]);

  React.useEffect(() => {
    void loadCards();
  }, [loadCards]);

  // Pulling down from the top of the first card is the same refresh the header
  // button starts; the indicator is decorative and carries no text.
  usePullToRefresh(scrollerRef, {
    enabled: !listLoading && !listFailed && cardCount > 0,
    indicatorRef: pullIndicatorRef,
    onRefresh: () => { void loadCards(); },
  });

  const loadMore = React.useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current || cardCount >= MAX_LOADED_CARDS) return;
    const sequence = loadSequence.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await readFeedCards(fetcher, nextCursor);
      if (sequence !== loadSequence.current) return;
      setCards((current) => [...(current ?? []), ...page.cards].slice(0, MAX_LOADED_CARDS));
      setNextCursor(page.nextCursor);
    } catch {
      if (sequence !== loadSequence.current) return;
      setLoadMoreFailed(true);
    } finally {
      loadingMoreRef.current = false;
      if (sequence === loadSequence.current) setLoadingMore(false);
    }
  }, [fetcher, nextCursor, cardCount]);

  // Only the card in front generates: one small-model call per visible card.
  React.useEffect(() => {
    if (!cards || cards.length === 0) return;
    const card = cards[Math.min(activeIndex, cards.length - 1)];
    if (!card) return;
    ensureUpdate(card);
    ensureMedia(card);
  }, [cards, activeIndex, ensureUpdate, ensureMedia]);

  // The next page arrives when the end comes into view. A failed page stays
  // put until the reader retries, so one bad request never erases the feed.
  React.useEffect(() => {
    if (cardCount === 0 || !nextCursor || loadMoreFailed) return;
    if (activeIndex >= cardCount - 2) void loadMore();
  }, [activeIndex, cardCount, nextCursor, loadMoreFailed, loadMore]);

  // A short stop is a skip, and a longer view is interest. An explicit
  // thumbs-down already records the negative signal, so it replaces this sample.
  const activeCardId = activeCard?.id ?? null;
  React.useEffect(() => {
    if (!activeCardId) return;
    const downvotedCardIds = downvotedCardIdsRef.current;
    const startedAt = Date.now();
    return () => {
      if (downvotedCardIds.delete(activeCardId)) return;
      const dwellMs = Date.now() - startedAt;
      void recordFeedEngagement(fetcher, [{
        sessionId: activeCardId,
        kind: dwellMs < 900 ? 'skip' : 'view',
        dwellMs,
      }]);
    };
  }, [activeCardId, fetcher]);

  const goTo = React.useCallback((index: number) => {
    const root = scrollerRef.current;
    if (!root) return;
    const clamped = Math.max(0, Math.min(index, Math.max(0, cardCount - 1)));
    root.scrollTo({ top: clamped * root.clientHeight, behavior: 'smooth' });
  }, [cardCount]);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A text field is typing, not paging: the comment composer and the card
      // creator live here, and their arrows belong to the caret.
      if (event.target instanceof HTMLElement
        && (event.target.isContentEditable || event.target.tagName === 'TEXTAREA' || event.target.tagName === 'INPUT')) {
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'PageDown') {
        event.preventDefault();
        goTo(activeIndex + 1);
      } else if (event.key === 'ArrowUp' || event.key === 'PageUp') {
        event.preventDefault();
        goTo(activeIndex - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        goTo(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        goTo(cardCount - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, cardCount, goTo]);

  const handleScroll = React.useCallback(() => {
    const root = scrollerRef.current;
    if (!root) return;
    const next = Math.round(root.scrollTop / (root.clientHeight || 1));
    const clamped = Math.max(0, Math.min(next, Math.max(0, cardCount - 1)));
    activeIndexRef.current = clamped;
    setActiveIndex((prev) => (prev === clamped ? prev : clamped));
  }, [cardCount]);

  const goBack = React.useCallback(() => {
    if (feedBackTarget(window.history.length) === 'back') {
      window.history.back();
      return;
    }
    window.location.assign('index.html');
  }, []);

  const retryUpdate = React.useCallback((card: FeedCard) => {
    startedUpdates.current.delete(card.id);
    ensureUpdate(card);
  }, [ensureUpdate]);

  // Force a new post even when the newest one is still current: the voice or
  // the model changed, and waiting for the session to go idle never ends. The
  // post joins the card's history; nothing already posted is rewritten.
  const newPost = React.useCallback((card: FeedCard) => {
    const cardId = card.id;
    setUpdates((prev) => ({ ...prev, [cardId]: { phase: 'loading', posts: [] } }));
    void readFeedPosts(fetcher, card.sessionId, { force: true }).then(
      (posts) => setUpdates((prev) => ({ ...prev, [cardId]: { phase: 'ready', posts } })),
      (error) => {
        const code = error instanceof FeedRequestError ? error.code : '';
        const phase = code === 'feed-deferred'
          ? 'deferred'
          : code === SMALL_MODEL_UNAVAILABLE
            ? 'noModel'
            : 'failed';
        setUpdates((prev) => ({ ...prev, [cardId]: { phase, posts: [] } }));
      },
    );
  }, [fetcher]);

  const openCard = React.useCallback((card: FeedCard) => {
    void recordFeedEngagement(fetcher, [{ sessionId: card.id, kind: 'open' }]);
  }, [fetcher]);

  const downvoteCard = React.useCallback((card: FeedCard) => {
    if (downvotedCardIdsRef.current.has(card.id)) return;
    downvotedCardIdsRef.current.add(card.id);
    void recordFeedEngagement(fetcher, [{ sessionId: card.id, kind: 'skip' }]);
  }, [fetcher]);

  const likeCard = React.useCallback((card: FeedCard, liked: boolean) => {
    setCards((prev) => (prev ? prev.map((item) => (item.id === card.id ? { ...item, liked } : item)) : prev));
    void setFeedCardLiked(fetcher, card.id, liked).catch(() => {
      setCards((prev) => (prev ? prev.map((item) => (item.id === card.id ? { ...item, liked: !liked } : item)) : prev));
    });
  }, [fetcher]);

  /** The refreshed pass an answered comment produced: keep the reader in place. */
  const receiveCards = React.useCallback((page: FeedCardPage | undefined) => {
    if (!page) return;
    const currentId = activeCardIdRef.current;
    setCards(page.cards);
    setNextCursor(page.nextCursor);
    setLoadMoreFailed(false);
    if (currentId && page.cards.some((card) => card.id === currentId)) {
      setPendingCardId(currentId);
      return;
    }
    setActiveIndex(0);
    activeIndexRef.current = 0;
    const root = scrollerRef.current;
    if (root) root.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  /** What the card creator produced: the feed shows the card it made. */
  const receiveCreated = React.useCallback((created: FeedCardCreated) => {
    // The created list is the newest answer: an in-flight load or suggestion
    // pass composed an older feed and must not replace this one.
    loadSequence.current += 1;
    const base = created.cards ?? [created.card, ...(cards ?? []).filter((card) => card.id !== created.card.id)];
    setCards(base);
    if (created.cards) setNextCursor(created.nextCursor ?? null);
    setListLoading(false);
    setListFailed(false);
    setLoadMoreFailed(false);
    setPendingCardId(created.card.id);
  }, [cards]);

  // The created card is where the reader expects to be: the list it joined is
  // shown, and the scroller settles on it.
  React.useEffect(() => {
    if (!pendingCardId || !cards || cards.length === 0) return;
    const index = cards.findIndex((card) => card.id === pendingCardId);
    setPendingCardId(null);
    if (index < 0) return;
    setActiveIndex(index);
    activeIndexRef.current = index;
    const root = scrollerRef.current;
    if (root) root.scrollTo({ top: index * root.clientHeight, behavior: 'auto' });
  }, [pendingCardId, cards]);

  return (
    <div
      className="relative h-[100dvh] overflow-hidden bg-background text-foreground"
      // SAFETY: custom CSS properties are not keys of `React.CSSProperties`.
      style={{ '--feed-bottom-inset': 'calc(4.5rem + var(--oc-safe-area-bottom, 0px))' } as React.CSSProperties}
    >
      <header
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 pe-3 ps-3 pt-3',
          headerOverlay && 'bg-gradient-to-b from-black/60 to-transparent pb-6',
        )}
      >
        <Button
          variant="ghost"
          size="icon"
          className={cn('pointer-events-auto', headerOverlay && 'text-white hover:bg-white/15 hover:text-white')}
          aria-label={t('feed.back')}
          onClick={goBack}
        >
          <Icon name={direction === 'rtl' ? 'arrow-right-s' : 'arrow-left-s'} className="size-5" />
        </Button>
        <div className="pointer-events-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className={cn(headerOverlay && 'text-white hover:bg-white/15 hover:text-white')}
            aria-label={t('feed.activity.open')}
            aria-pressed={activityOpen}
            disabled={!activeCard}
            onClick={() => setActivityOpen(true)}
          >
            <Icon name="pulse" className="size-5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={cn(headerOverlay && 'text-white hover:bg-white/15 hover:text-white')}
            aria-label={t('feed.refresh')}
            onClick={() => { void loadCards(); }}
          >
            <Icon name="refresh" className="size-5" />
          </Button>
        </div>
      </header>

      <div
        ref={pullIndicatorRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center opacity-0"
      >
        <span className="flex size-10 items-center justify-center rounded-full border border-border/60 bg-background/90 text-muted-foreground shadow-sm backdrop-blur-md">
          <Icon name="refresh" className="size-5" />
        </span>
      </div>

      {listLoading ? (
        <div className="flex h-full items-center justify-center px-6">
          <p className="text-sm text-muted-foreground">{t('feed.loading')}</p>
        </div>
      ) : null}

      {!listLoading && listFailed ? (
        <div className="mx-auto flex h-full max-w-sm flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-base text-foreground">{t('feed.error.title')}</p>
          <Button variant="secondary" size="sm" onClick={() => { void loadCards(); }}>{t('feed.retry')}</Button>
        </div>
      ) : null}

      {!listLoading && !listFailed && cardCount === 0 ? (
        <div className="mx-auto flex h-full max-w-sm flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-base font-medium text-foreground">{t('feed.empty.title')}</p>
          <p className="text-sm text-muted-foreground">{t('feed.empty.body')}</p>
        </div>
      ) : null}

      {!listLoading && !listFailed && cardCount > 0 ? (
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          aria-busy={loadingMore}
          className="h-full snap-y snap-mandatory overflow-y-auto overscroll-y-contain"
        >
          {cards ? cards.map((card, position) => (
            <FeedCardView
              key={`${card.id}-${position}`}
              card={card}
              index={position}
              count={cardCount}
              posts={updates[card.id]}
              media={media[card.id]}
              active={card.id === activeCard?.id}
              onRetryPosts={() => { if (card.canPost) retryUpdate(card); }}
              onNewPost={() => { if (card.canPost) newPost(card); }}
              onOpenComments={setCommentsCard}
              onLike={likeCard}
              onDownvote={downvoteCard}
              onOpenSession={() => openCard(card)}
              fetcher={fetcher}
              mediaFileSrc={mediaFileSrc}
              mediaVideoSrc={mediaVideoSrc}
              mediaPosterSrc={mediaPosterSrc}
            />
          )) : null}
        </div>
      ) : null}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-30">
        {loadMoreFailed ? (
          <div className="flex justify-center pb-2">
            <Button
              variant="secondary"
              size="sm"
              className="pointer-events-auto"
              onClick={() => { setLoadMoreFailed(false); void loadMore(); }}
            >
              {t('feed.retry')}
            </Button>
          </div>
        ) : null}
        <div className="flex justify-center border-t border-border/40 bg-background/85 pb-[calc(0.5rem+var(--oc-safe-area-bottom,0px))] pt-2 backdrop-blur-md">
          <Button
            variant="default"
            size="icon"
            aria-label={t('feed.create.open')}
            aria-pressed={createOpen}
            className="pointer-events-auto size-14 rounded-full"
            onClick={() => setCreateOpen(true)}
          >
            <Icon name="add" className="size-7" />
          </Button>
        </div>
      </div>

      <FeedActivitySheet
        open={activityOpen}
        fetcher={fetcher}
        cardId={activeCard?.id ?? null}
        onClose={() => setActivityOpen(false)}
      />

      <FeedCommentsSheet
        open={commentsCard !== null}
        cardId={commentsCard?.id ?? ''}
        fetcher={fetcher}
        onCards={receiveCards}
        onClose={() => setCommentsCard(null)}
      />

      <FeedCreateSheet
        open={createOpen}
        fetcher={fetcher}
        onClose={() => setCreateOpen(false)}
        onCreated={receiveCreated}
      />
    </div>
  );
}
