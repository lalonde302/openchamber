import React from 'react';

import { Icon } from '@openchamber/ui/components/icon/Icon';
import { Button } from '@openchamber/ui/components/ui/button';
import { MobileOverlayPanel } from '@openchamber/ui/components/ui/MobileOverlayPanel';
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

function PostsBlock({ state, onRetry, lead, overlay = false }: {
  state: PostsState | undefined;
  onRetry: () => void;
  lead?: React.ReactNode;
  overlay?: boolean;
}) {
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
  // The title, body and newest post share one prose block. A card that cannot
  // post shows the same block with no caption behind it.
  const withLead = (text: React.ReactNode, className: string) => (
    <p className={className}>
      {lead}
      {lead && text ? ' ' : null}
      {text}
    </p>
  );
  if (!state) return lead ? <p className={bodyClass}>{lead}</p> : null;
  if (state.phase === 'loading') {
    return withLead(t('feed.update.loading'), cn(placeholderClass, 'animate-pulse'));
  }
  if (state.phase === 'deferred') {
    return withLead(t('feed.update.deferred'), placeholderClass);
  }
  if (state.phase === 'failed' || state.phase === 'noModel') {
    // The server answers "no small model" from the model list it can see right
    // now, which is also empty while an instance is still starting. The
    // message names the likely cause; the retry covers the transient case.
    const noModel = state.phase === 'noModel';
    return (
      <div className="flex flex-col items-start gap-2">
        {withLead(
          noModel ? t('feed.smallModelMissing') : t('feed.update.failed'),
          noModel ? placeholderClass : (overlay ? 'text-base leading-relaxed text-white/95 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.6)]' : 'text-base leading-relaxed text-[var(--error-text)]'),
        )}
        <Button variant="secondary" size="sm" onClick={onRetry}>{t('feed.retry')}</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <p ref={bodyRef} className={cn(bodyClass, overlay && !expanded && 'line-clamp-2')}>
        {lead}
        {lead && captionText ? ' ' : null}
        {captionText}
      </p>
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

function CardSection({ card, index, count, children }: {
  card: FeedCard;
  index: number;
  count: number;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section
      data-feed-card={card.id}
      aria-label={t('feed.position', { index: index + 1, count })}
      className="relative h-full w-full snap-start snap-always"
    >
      <div className="flex h-full flex-col overflow-y-auto overscroll-contain px-6 pb-[calc(var(--feed-bottom-inset)+1rem)] pt-20">
        <div className="mx-auto my-auto flex w-full min-w-0 max-w-xl flex-col gap-4 break-words">
          {children}
        </div>
      </div>
    </section>
  );
}

/**
 * The prose that opens a card: its title, what the card carries, and the
 * sessions behind it. Everything reads as one text block, with session names as
 * inline links. There is no separate heading, kicker, or source row.
 */
function CardIntro({ card, overlay, onOpenSession }: {
  card: FeedCard;
  overlay: boolean;
  onOpenSession: () => void;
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
  const sessionHref = card.sessionId ? feedSessionHref(card.sessionId) : null;
  const previewHref = typeof card.preview?.url === 'string' && /^https?:\/\//.test(card.preview.url)
    ? card.preview.url
    : null;
  const linkClass = overlay
    ? 'hover:underline decoration-white/40 underline-offset-2'
    : 'hover:underline underline-offset-2';
  return (
    <>
      {card.goal ? <GoalChip status={card.goal.status} /> : null}
      {title ? (
        <>
          {card.goal ? ' ' : null}
          {sessionHref ? (
            <a href={sessionHref} onClick={onOpenSession} className={linkClass} dir="auto">
              <span className="font-medium">{title}</span>
            </a>
          ) : (
            <span dir="auto" className="font-medium">{title}</span>
          )}
        </>
      ) : null}
      {card.goal?.objectiveExcerpt && card.goal.objectiveExcerpt !== title ? (
        <>{' '}{card.goal.objectiveExcerpt}</>
      ) : null}
      {card.answeredComment ? <>{' '}<span dir="auto" className="italic">{card.answeredComment}</span></> : null}
      {bodyText ? <>{' '}<span dir="auto">{bodyText}</span></> : null}
      {sourceKey && sourceItems.length > 0 ? sourceItems.map((source, sourceIndex) => (
        <React.Fragment key={source.sessionId}>
          {sourceIndex > 0 ? ' · ' : ' '}
          {/* SAFETY: the source keys pair with the kicker keys the server sends. */}
          <a href={feedSessionHref(source.sessionId)} onClick={onOpenSession} className={linkClass} dir="auto">
            {t(sourceKey, { title: source.title })}
          </a>
        </React.Fragment>
      )) : null}
      {!sourceKey && sessionHref ? (
        <>
          {' '}
          <a href={sessionHref} onClick={onOpenSession} className={linkClass}>{t('feed.card.open')}</a>
        </>
      ) : null}
      {previewHref ? (
        <>
          {' · '}
          <a href={previewHref} target="_blank" rel="noreferrer noopener" className={linkClass}>Open preview</a>
        </>
      ) : null}
      {card.issue ? <>{' '}<span>· {card.issue.identifier || card.issue.title}</span></> : null}
    </>
  );
}

/** The card's prose flattened to one line for the ticker above the footer. */
function useTickerText(card: FeedCard | null, posts: PostsState | undefined): string {
  const { t } = useI18n();
  if (!card) return '';
  const parts: string[] = [];
  const title = card.title || card.goal?.objectiveExcerpt || card.sessionTitle || card.directoryLabel;
  if (title) parts.push(title);
  if (card.goal?.objectiveExcerpt && card.goal.objectiveExcerpt !== title) parts.push(card.goal.objectiveExcerpt);
  if (card.answeredComment) parts.push(card.answeredComment);
  const body = card.body ?? (card.formId ? t('feed.question.body') : null);
  if (body) parts.push(body);
  if (card.canPost && posts?.phase === 'ready') {
    const latest = posts.posts[posts.posts.length - 1];
    if (latest?.text) parts.push(latest.text);
  } else if (card.canPost && posts?.phase === 'loading') {
    parts.push(t('feed.update.loading'));
  }
  return parts.map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ');
}

/** Scroll speed of the ticker, in CSS pixels per second. */
const TICKER_SPEED_PX_PER_SECOND = 40;

/**
 * One line of card text just above the footer. Text that fits stays still;
 * text that runs long scrolls as a seamless loop, paused while pointed at and
 * left still for readers who ask for reduced motion. Tapping it opens the
 * card's actions sheet, where the full text is readable.
 */
function FeedTicker({ text, actionsOpen, disabled, onOpenActions }: {
  text: string;
  actionsOpen: boolean;
  disabled: boolean;
  onOpenActions: () => void;
}) {
  const { t, direction } = useI18n();
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const firstRef = React.useRef<HTMLSpanElement>(null);
  const secondRef = React.useRef<HTMLSpanElement>(null);
  const trackRef = React.useRef<HTMLDivElement>(null);
  const animationRef = React.useRef<Animation | null>(null);
  const [overflowing, setOverflowing] = React.useState(false);

  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const first = firstRef.current;
    if (!viewport || !first) return;
    const measure = () => setOverflowing(first.scrollWidth > viewport.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [text]);

  React.useEffect(() => {
    const track = trackRef.current;
    const first = firstRef.current;
    const second = secondRef.current;
    if (!overflowing || !track || !first || !second || typeof track.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const distance = Math.abs(second.offsetLeft - first.offsetLeft);
    if (distance <= 0) return;
    const sign = direction === 'rtl' ? 1 : -1;
    const animation = track.animate(
      [{ transform: 'translateX(0)' }, { transform: `translateX(${sign * distance}px)` }],
      { duration: (distance / TICKER_SPEED_PX_PER_SECOND) * 1000, iterations: Infinity, easing: 'linear', delay: 1200 },
    );
    animationRef.current = animation;
    return () => {
      animation.cancel();
      animationRef.current = null;
    };
  }, [overflowing, text, direction]);

  return (
    <div className="pointer-events-auto flex h-9 items-center gap-1 border-t border-border/40 bg-background pe-1 ps-4">
      <button
        type="button"
        onClick={onOpenActions}
        disabled={disabled}
        title={text}
        onPointerEnter={() => animationRef.current?.pause()}
        onPointerLeave={() => animationRef.current?.play()}
        onFocus={() => animationRef.current?.pause()}
        onBlur={() => animationRef.current?.play()}
        className="min-w-0 flex-1 rounded text-start text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div ref={viewportRef} className="overflow-hidden whitespace-nowrap">
          <div ref={trackRef} className={cn('flex whitespace-nowrap', overflowing ? 'w-max' : 'w-full')}>
            <span ref={firstRef} dir="auto" className={cn(!overflowing && 'min-w-0 truncate')}>{text}</span>
            {overflowing ? <span ref={secondRef} aria-hidden="true" dir="auto" className="ps-12">{text}</span> : null}
          </div>
        </div>
      </button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t('feed.actions.open')}
        aria-expanded={actionsOpen}
        disabled={disabled}
        className="size-8 shrink-0"
        onClick={onOpenActions}
      >
        <Icon name="more-2" className="size-5" />
      </Button>
    </div>
  );
}

/**
 * The actions every card shares, gathered in one pull-up sheet so nothing
 * floats over the card itself (an embedded game owns its touches): feedback,
 * comments, a new caption, sound, links out, and the card's full text.
 */
function FeedCardActionsSheet({
  open, card, posts, downvoted, showSound, muted, fetcher, onClose, onLike, onDownvote,
  onOpenComments, onNewPost, onRetryPosts, onToggleSound, onOpenActivity, onRefresh, onCreateCard, onOpenSession,
}: {
  open: boolean;
  card: FeedCard | null;
  posts: PostsState | undefined;
  downvoted: boolean;
  showSound: boolean;
  muted: boolean;
  fetcher: FeedFetcher;
  onClose: () => void;
  onLike: () => void;
  onDownvote: () => void;
  onOpenComments: () => void;
  onNewPost: () => void;
  onRetryPosts: () => void;
  onToggleSound: () => void;
  onOpenActivity: () => void;
  onRefresh: () => void;
  onCreateCard: () => void;
  onOpenSession: () => void;
}) {
  const { t } = useI18n();
  const action = 'flex min-w-0 flex-col items-center gap-1.5 rounded-xl border border-border/60 bg-muted/50 px-1 py-3 text-xs font-medium text-foreground no-underline hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-interactive-selection aria-pressed:text-interactive-selection-foreground';
  const previewHref = card && typeof card.preview?.url === 'string' && /^https?:\/\//.test(card.preview.url)
    ? card.preview.url
    : null;
  const sessionHref = card?.sessionId ? feedSessionHref(card.sessionId) : null;
  return (
    <MobileOverlayPanel open={open && card !== null} title={t('feed.actions.title')} onClose={onClose}>
      {card ? (
        <div className="flex flex-col gap-4 px-2 py-3">
          <div className="grid grid-cols-4 gap-2">
            {card.formId && sessionHref ? (
              <a href={sessionHref} onClick={onOpenSession} aria-label={t('feed.question.answer')} className={action}>
                <Icon name="question" className="size-5" />
                <span className="truncate">{t('feed.question.answer')}</span>
              </a>
            ) : null}
            <button type="button" onClick={onLike} aria-label={t('feed.card.feedback.like')} aria-pressed={card.liked === true} className={action}>
              <Icon name="heart" className="size-5" />
              <span className="truncate">{t('feed.actions.like')}</span>
            </button>
            <button type="button" onClick={onDownvote} aria-label={t('feed.card.feedback.downvote')} aria-pressed={downvoted} className={action}>
              <Icon name="thumb-down" className="size-5" />
              <span className="truncate">{t('feed.actions.less')}</span>
            </button>
            <button type="button" onClick={onOpenComments} aria-label={t('feed.comments.open', { count: card.commentCount })} className={action}>
              <Icon name="chat-3" className="size-5" />
              <span className="truncate">{card.commentCount > 0 ? card.commentCount : t('feed.actions.comments')}</span>
            </button>
            {card.canPost ? (
              <button type="button" onClick={onNewPost} aria-label={t('feed.update.refresh')} className={action}>
                <Icon name="refresh" className="size-5" />
                <span className="truncate">{t('feed.actions.newPost')}</span>
              </button>
            ) : null}
            {showSound ? (
              <button
                type="button"
                onClick={onToggleSound}
                aria-label={t(muted ? 'feed.media.mute' : 'feed.media.unmute')}
                aria-pressed={!muted}
                className={action}
              >
                <Icon name={muted ? 'volume-mute' : 'volume-up'} className="size-5" />
                <span className="truncate">{t('feed.actions.sound')}</span>
              </button>
            ) : null}
            {previewHref ? (
              <a href={previewHref} target="_blank" rel="noreferrer noopener" className={action}>
                <Icon name="external-link" className="size-5" />
                <span className="truncate">{t('feed.actions.preview')}</span>
              </a>
            ) : null}
            {sessionHref ? (
              <a href={sessionHref} onClick={onOpenSession} className={action}>
                <Icon name="chat-1" className="size-5" />
                <span className="truncate">{t('feed.actions.session')}</span>
              </a>
            ) : null}
            <button type="button" onClick={onOpenActivity} aria-label={t('feed.activity.open')} className={action}>
              <Icon name="pulse" className="size-5" />
              <span className="truncate">{t('feed.actions.activity')}</span>
            </button>
            <button type="button" onClick={onRefresh} aria-label={t('feed.refresh')} className={action}>
              <Icon name="refresh" className="size-5" />
              <span className="truncate">{t('feed.refresh')}</span>
            </button>
            <button type="button" onClick={onCreateCard} aria-label={t('feed.create.open')} className={action}>
              <Icon name="add" className="size-5" />
              <span className="truncate">{t('feed.actions.newCard')}</span>
            </button>
          </div>
          <div className="flex min-w-0 flex-col gap-3 break-words">
            <PostsBlock
              state={card.canPost ? posts : undefined}
              onRetry={onRetryPosts}
              lead={<CardIntro card={card} overlay={false} onOpenSession={onOpenSession} />}
              overlay={false}
            />
            {card.selection ? (
              <FeedSelectionFeedback cardId={card.id} selection={card.selection} fetcher={fetcher} overlay={false} />
            ) : null}
          </div>
        </div>
      ) : null}
    </MobileOverlayPanel>
  );
}

type FeedCardViewProps = {
  card: FeedCard;
  index: number;
  count: number;
  posts: PostsState | undefined;
  media: string | null | undefined;
  active: boolean;
  muted: boolean;
  onRetryPosts: () => void;
  onOpenSession: () => void;
  mediaFileSrc: (cardId: string) => string;
  mediaVideoSrc: (cardId: string) => string | null;
  mediaPosterSrc: (cardId: string) => string | null;
};

function FeedCardView({
  card, index, count, posts, media, active, muted, onRetryPosts, onOpenSession,
  mediaFileSrc, mediaVideoSrc, mediaPosterSrc,
}: FeedCardViewProps) {
  const { t } = useI18n();
  // A failed load must drop the media layout, not leave a dark panel over nothing.
  const [mediaFailed, setMediaFailed] = React.useState(false);
  const previewUrl = typeof card.preview?.url === 'string' && /^https?:\/\//.test(card.preview.url)
    ? card.preview.url
    : null;
  const previewMode = Boolean(previewUrl) && !mediaFailed;
  const videoSrc = card.canPlayVideo ? mediaVideoSrc(card.id) : null;
  const videoMode = Boolean(videoSrc) && !mediaFailed && !previewMode;
  const overlay = (previewMode || videoMode || (card.canShowMedia && Boolean(media))) && !mediaFailed;
  const title = card.title || card.goal?.objectiveExcerpt || card.sessionTitle || card.directoryLabel;
  const videoRef = React.useRef<HTMLVideoElement>(null);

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

  React.useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    element.muted = muted;
    if (!muted && active) {
      const playing = element.play();
      if (playing) void playing.catch(() => {});
    }
  }, [muted, active]);

  if (overlay) {
    return (
      <section
        data-feed-card={card.id}
        aria-label={t('feed.position', { index: index + 1, count })}
        className="relative h-full w-full snap-start snap-always"
      >
        {/* The media is the card, edge to edge, and stops above the ticker and
            footer so no control covers it. Its text lives in the ticker. */}
        <div className="absolute inset-x-0 top-0 bottom-[var(--feed-bottom-inset)] overflow-hidden bg-background">
          {previewMode && previewUrl ? (
            <iframe
              src={previewUrl}
              title={title || 'Preview'}
              loading="lazy"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              className="absolute inset-0 h-full w-full border-0 bg-white"
            />
          ) : videoSrc ? (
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
        </div>
      </section>
    );
  }

  return (
    <CardSection card={card} index={index} count={count}>
      <PostsBlock
        state={card.canPost ? posts : undefined}
        onRetry={onRetryPosts}
        lead={<CardIntro card={card} overlay={false} onOpenSession={onOpenSession} />}
        overlay={false}
      />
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
  const [actionsOpen, setActionsOpen] = React.useState(false);
  const [muted, setMuted] = React.useState(true);
  const [downvotedIds, setDownvotedIds] = React.useState<ReadonlySet<string>>(() => new Set());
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
  const headerOverlay = Boolean(activeCard && (media[activeCard.id] || activeCard.canPlayVideo || activeCard.preview?.url));
  const tickerText = useTickerText(activeCard, activeCard ? updates[activeCard.id] : undefined);
  const activeHasSound = Boolean(activeCard?.canPlayVideo && mediaVideoSrc(activeCard.id) && !activeCard.preview?.url);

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
    setDownvotedIds((prev) => new Set(prev).add(card.id));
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
    <div className="flex h-[100dvh] justify-center bg-muted">
      {/* One short-video frame: a 9:16 column, never wider than the screen. */}
      <div
        className="relative h-full w-full max-w-[56.25dvh] overflow-hidden bg-background text-foreground"
        // SAFETY: custom CSS properties are not keys of `React.CSSProperties`.
        // The bottom stack is the ticker (2.25rem) over the footer bar (4.5rem).
        style={{ '--feed-bottom-inset': 'calc(6.75rem + var(--oc-safe-area-bottom, 0px))' } as React.CSSProperties}
      >
        <header
          className={cn(
            'pointer-events-none absolute start-0 top-0 z-20 flex items-center ps-3 pt-3',
          )}
        >
          <Button
            variant="ghost"
            size="icon"
            className={cn('pointer-events-auto rounded-full', headerOverlay && 'bg-black/40 text-white backdrop-blur-sm hover:bg-black/60 hover:text-white')}
            aria-label={t('feed.back')}
            onClick={goBack}
          >
            <Icon name={direction === 'rtl' ? 'arrow-right-s' : 'arrow-left-s'} className="size-5" />
          </Button>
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
          <div className="mx-auto flex h-full max-w-sm flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-base font-medium text-foreground">{t('feed.empty.title')}</p>
            <p className="text-sm text-muted-foreground">{t('feed.empty.body')}</p>
            <Button variant="secondary" size="sm" aria-label={t('feed.create.open')} onClick={() => setCreateOpen(true)}>
              {t('feed.actions.newCard')}
            </Button>
          </div>
        ) : null}

        {!listLoading && !listFailed && cardCount > 0 ? (
          <div
            ref={scrollerRef}
            onScroll={handleScroll}
            aria-busy={loadingMore}
            className="h-full snap-y snap-mandatory overflow-x-hidden overflow-y-auto overscroll-y-contain"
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
                muted={muted}
                onRetryPosts={() => { if (card.canPost) retryUpdate(card); }}
                onOpenSession={() => openCard(card)}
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
          <FeedTicker
            text={tickerText}
            actionsOpen={actionsOpen}
            disabled={!activeCard}
            onOpenActions={() => setActionsOpen(true)}
          />
          {/* Opaque bar: interactive cards (e.g. an embedded game) take touch
              input, so swiping can't be relied on. The arrows page cards. */}
          <div className="pointer-events-auto grid grid-cols-3 items-center border-t border-border/40 bg-background px-6 pb-[calc(0.5rem+var(--oc-safe-area-bottom,0px))] pt-2">
            <div className="flex justify-start">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('feed.nav.previous')}
                disabled={cardCount === 0 || activeIndex <= 0}
                className="size-12 rounded-full"
                onClick={() => goTo(activeIndex - 1)}
              >
                <Icon name="arrow-up-s" className="size-7" />
              </Button>
            </div>
            <div className="flex justify-center">
              <Button
                variant="default"
                size="icon"
                aria-label={t('feed.chat.open')}
                aria-pressed={commentsCard !== null && commentsCard.id === activeCard?.id}
                disabled={!activeCard}
                className="size-14 rounded-full"
                onClick={() => { if (activeCard) setCommentsCard(activeCard); }}
              >
                <Icon name="chat-3" className="size-7" />
              </Button>
            </div>
            <div className="flex justify-end">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('feed.nav.next')}
                disabled={cardCount === 0 || activeIndex >= cardCount - 1}
                className="size-12 rounded-full"
                onClick={() => goTo(activeIndex + 1)}
              >
                <Icon name="arrow-down-s" className="size-7" />
              </Button>
            </div>
          </div>
        </div>

        <FeedCardActionsSheet
          open={actionsOpen}
          card={activeCard}
          posts={activeCard ? updates[activeCard.id] : undefined}
          downvoted={activeCard ? downvotedIds.has(activeCard.id) : false}
          showSound={activeHasSound}
          muted={muted}
          fetcher={fetcher}
          onClose={() => setActionsOpen(false)}
          onLike={() => { if (activeCard) likeCard(activeCard, activeCard.liked !== true); }}
          onDownvote={() => { if (activeCard) downvoteCard(activeCard); }}
          onOpenComments={() => { setActionsOpen(false); if (activeCard) setCommentsCard(activeCard); }}
          onNewPost={() => { if (activeCard?.canPost) newPost(activeCard); }}
          onRetryPosts={() => { if (activeCard?.canPost) retryUpdate(activeCard); }}
          onToggleSound={() => setMuted((current) => !current)}
          onOpenActivity={() => { setActionsOpen(false); setActivityOpen(true); }}
          onRefresh={() => { setActionsOpen(false); void loadCards(); }}
          onCreateCard={() => { setActionsOpen(false); setCreateOpen(true); }}
          onOpenSession={() => { if (activeCard) openCard(activeCard); }}
        />

        <FeedActivitySheet
          open={activityOpen}
          fetcher={fetcher}
          cardId={activeCard?.id ?? null}
          onClose={() => setActivityOpen(false)}
        />

        <FeedCommentsSheet
          open={commentsCard !== null}
          cardId={commentsCard?.id ?? ''}
          card={commentsCard}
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
    </div>
  );
}
