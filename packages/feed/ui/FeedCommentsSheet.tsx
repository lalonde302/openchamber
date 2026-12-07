import React from 'react';

import { Icon } from '@openchamber/ui/components/icon/Icon';
import { Button } from '@openchamber/ui/components/ui/button';
import { MobileOverlayPanel } from '@openchamber/ui/components/ui/MobileOverlayPanel';
import { useI18n } from '@openchamber/ui/lib/i18n';
import { runtimeFetch } from '@openchamber/ui/lib/runtime-fetch';
import { feedSessionHref } from '@openchamber/ui/lib/feedSurface';
import { CommentComposer } from './FeedCommentComposer';
import { FeedActivitySheet } from './FeedActivitySheet';
import { FeedMarkdown } from './FeedMarkdown';
import {
  postFeedComment,
  readFeedComments,
  recordFeedEngagement,
  type FeedCard,
  type FeedCardPage,
  type FeedComment,
  type FeedFetcher,
} from './feedData';

type LiveState = {
  messages: FeedComment[];
  running: boolean;
  /** The last send failed. */
  failed: boolean;
  /** The last read of the card's comment log failed. */
  logFailed: boolean;
};

const COMMENT_POLL_MS = 1500;
const CARD_TARGET = 'card';

/**
 * One comment, Reddit-style: an author line, the text, and where a sent
 * comment went. The feed's replies are indented under the comment they answer.
 */
function CommentRow({ comment, timeFormat, onOpenTrace }: {
  comment: FeedComment;
  timeFormat: Intl.DateTimeFormat;
  onOpenTrace: (commentId: string) => void;
}) {
  const { t } = useI18n();
  const isUser = comment.role === 'user';
  const at = comment.at > 0 ? timeFormat.format(new Date(comment.at)) : null;
  return (
    <article className={comment.role === 'assistant' ? 'flex flex-col gap-1 border-s border-border/40 ps-3' : 'flex flex-col gap-1'}>
      <div className="flex items-baseline gap-2 text-xs">
        <span className={isUser ? 'font-medium text-foreground' : 'font-medium text-muted-foreground'}>
          {isUser ? t('feed.comments.authorYou') : t('feed.comments.authorFeed')}
        </span>
        {at ? <span className="text-muted-foreground/70">{at}</span> : null}
      </div>
      <FeedMarkdown content={comment.text} className="text-sm" />
      {comment.askedIn ? (
        <a
          href={feedSessionHref(comment.askedIn.sessionId)}
          className="self-start text-xs text-muted-foreground hover:text-foreground"
        >
          {t('feed.comments.asked', { title: comment.askedIn.title })}
        </a>
      ) : null}
      {isUser && !comment.id.startsWith('local-') ? (
        <button
          type="button"
          className="self-start text-xs text-muted-foreground hover:text-foreground hover:underline"
          onClick={() => onOpenTrace(comment.id)}
        >
          {t('feed.activity.trace')}
        </button>
      ) : null}
    </article>
  );
}

/**
 * The card's fold-out workspace: header context, quick actions, full card
 * details, and the card's comment/chat thread with a pinned composer (small
 * model reply or OpenChamber agent spin-up). Everything lives over the card so
 * interactive media/games keep their own touch surface.
 */
export const FeedCommentsSheet: React.FC<{
  open: boolean;
  cardId: string;
  card?: FeedCard | null;
  downvoted?: boolean;
  showSound?: boolean;
  muted?: boolean;
  details?: React.ReactNode;
  onLike?: () => void;
  onDownvote?: () => void;
  onNewPost?: () => void;
  onToggleSound?: () => void;
  onOpenActivity?: () => void;
  onRefresh?: () => void;
  onCreateCard?: () => void;
  onOpenSession?: () => void;
  onCards?: (page: FeedCardPage | undefined) => void;
  onClose: () => void;
  fetcher?: FeedFetcher;
}> = ({
  open,
  cardId,
  card = null,
  downvoted = false,
  showSound = false,
  muted = true,
  details = null,
  onLike,
  onDownvote,
  onNewPost,
  onToggleSound,
  onOpenActivity,
  onRefresh,
  onCreateCard,
  onOpenSession,
  onCards,
  onClose,
  fetcher = runtimeFetch,
}) => {
  const { t, locale } = useI18n();
  const [live, setLive] = React.useState<Record<string, LiveState>>({});
  const [traceCommentId, setTraceCommentId] = React.useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = React.useState(true);
  const timers = React.useRef(new Map<string, number>());

  const targetKey = cardId || CARD_TARGET;

  const timeFormat = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    [locale],
  );

  const stopPoll = React.useCallback((key: string) => {
    const timer = timers.current.get(key);
    if (timer !== undefined) {
      window.clearInterval(timer);
      timers.current.delete(key);
    }
  }, []);

  const poll = React.useCallback(async (key: string) => {
    if (!cardId) return null;
    try {
      const result = await readFeedComments(fetcher, cardId);
      setLive((prev) => ({
        ...prev,
        [key]: {
          messages: result.messages,
          running: result.running,
          failed: prev[key]?.failed ?? false,
          logFailed: false,
        },
      }));
      return result;
    } catch {
      setLive((prev) => ({
        ...prev,
        [key]: {
          messages: prev[key]?.messages ?? [],
          running: false,
          failed: prev[key]?.failed ?? false,
          logFailed: true,
        },
      }));
      return null;
    }
  }, [cardId, fetcher]);

  const startPoll = React.useCallback((key: string) => {
    stopPoll(key);
    const timer = window.setInterval(() => {
      void poll(key).then((result) => {
        if (result && !result.running) stopPoll(key);
      });
    }, COMMENT_POLL_MS);
    timers.current.set(key, timer);
  }, [poll, stopPoll]);

  // Opening the sheet reads the card's comment log once, so the exchange the
  // card already carries is visible before anything is sent. A turn still
  // running keeps the poll going until it settles.
  React.useEffect(() => {
    if (!open || !cardId) return;
    let cancelled = false;
    void poll(targetKey).then((result) => {
      if (!cancelled && result?.running) startPoll(targetKey);
    });
    return () => {
      cancelled = true;
    };
  }, [open, cardId, targetKey, poll, startPoll]);

  React.useEffect(() => () => {
    for (const timer of timers.current.values()) window.clearInterval(timer);
    timers.current.clear();
  }, []);

  React.useEffect(() => {
    if (!open) setTraceCommentId(null);
  }, [open]);

  const send = React.useCallback(async (key: string, text: string, mode: 'chat' | 'agent' = 'chat') => {
    const optimistic: FeedComment = { id: `local-${Date.now()}`, role: 'user', text, at: Date.now() };
    setLive((prev) => ({
      ...prev,
      [key]: {
        messages: [...(prev[key]?.messages ?? []), optimistic],
        running: true,
        failed: false,
        logFailed: prev[key]?.logFailed ?? false,
      },
    }));
    try {
      const result = await postFeedComment(fetcher, cardId, { text, mode });
      void recordFeedEngagement(fetcher, [{ sessionId: cardId, kind: 'comment' }]);
      if (result.action === 'answer') {
        // The feed wrote the reply itself; there is no session turn to poll.
        onCards?.(result.cards
          ? { cards: result.cards, nextCursor: result.nextCursor ?? null }
          : undefined);
        await poll(key);
        return;
      }
      const refreshed = await poll(key);
      if (refreshed?.running) startPoll(key);
    } catch {
      setLive((prev) => ({
        ...prev,
        [key]: {
          messages: prev[key]?.messages ?? [],
          running: false,
          failed: true,
          logFailed: prev[key]?.logFailed ?? false,
        },
      }));
    }
  }, [cardId, fetcher, onCards, poll, startPoll]);

  const cardLive = live[targetKey];
  const cardTitle = card?.title || card?.goal?.objectiveExcerpt || card?.sessionTitle || t('feed.chat.title');
  const previewUrl = card && typeof card.preview?.url === 'string' && /^https?:\/\//.test(card.preview.url)
    ? card.preview.url
    : null;
  const sessionHref = card?.sessionId ? feedSessionHref(card.sessionId) : null;
  const previewMeta = [card?.preview?.branch, card?.preview?.commitSha?.slice(0, 7)].filter(Boolean).join(' · ');
  const metaLine = [
    card?.directoryLabel,
    previewMeta,
    card?.issue?.identifier || card?.issue?.title,
  ].filter(Boolean).join(' · ');
  const messageCount = cardLive?.messages.length ?? card?.commentCount ?? 0;
  const actionTile = 'flex min-w-0 flex-col items-center gap-1 rounded-xl border border-border/60 bg-muted/50 px-1 py-2 text-xs font-medium text-foreground no-underline hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-interactive-selection aria-pressed:text-interactive-selection-foreground';
  const hasActions = Boolean(onLike || onDownvote || onNewPost || onToggleSound || onOpenActivity || onRefresh || onCreateCard || previewUrl || sessionHref);

  return (
    <>
      <MobileOverlayPanel
        open={open}
        title={cardTitle}
        onClose={onClose}
        contentMaxHeightClassName="max-h-[min(85vh,760px)]"
        renderHeader={(closeButton) => (
          <div className="flex items-start justify-between gap-2 border-b border-border/40 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <h2 className="truncate typography-ui-label font-semibold text-foreground" dir="auto">{cardTitle}</h2>
              {metaLine ? (
                <p className="mt-0.5 truncate text-xs text-muted-foreground" dir="auto">{metaLine}</p>
              ) : null}
            </div>
            {closeButton}
          </div>
        )}
        footer={(
          <CommentComposer
            label={card?.directoryLabel || t('feed.comments.onCard')}
            running={cardLive?.running ?? false}
            failed={cardLive?.failed ?? false}
            onSend={(text) => send(targetKey, text, 'chat')}
            onRunAgent={(text) => send(targetKey, text, 'agent')}
          />
        )}
      >
        <div className="flex flex-col gap-3 px-2 py-2">
          {hasActions ? (
            <div className="grid grid-cols-4 gap-1.5">
              {card?.formId && sessionHref ? (
                <a href={sessionHref} onClick={onOpenSession} aria-label={t('feed.question.answer')} className={actionTile}>
                  <Icon name="question" className="size-4" />
                  <span className="truncate">{t('feed.question.answer')}</span>
                </a>
              ) : null}
              {onLike ? (
                <button type="button" onClick={onLike} aria-label={t('feed.card.feedback.like')} aria-pressed={card?.liked === true} className={actionTile}>
                  <Icon name="heart" className="size-4" />
                  <span className="truncate">{t('feed.actions.like')}</span>
                </button>
              ) : null}
              {onDownvote ? (
                <button type="button" onClick={onDownvote} aria-label={t('feed.card.feedback.downvote')} aria-pressed={downvoted} className={actionTile}>
                  <Icon name="thumb-down" className="size-4" />
                  <span className="truncate">{t('feed.actions.less')}</span>
                </button>
              ) : null}
              {card?.canPost && onNewPost ? (
                <button type="button" onClick={onNewPost} aria-label={t('feed.update.refresh')} className={actionTile}>
                  <Icon name="refresh" className="size-4" />
                  <span className="truncate">{t('feed.actions.newPost')}</span>
                </button>
              ) : null}
              {showSound && onToggleSound ? (
                <button
                  type="button"
                  onClick={onToggleSound}
                  aria-label={t(muted ? 'feed.media.mute' : 'feed.media.unmute')}
                  aria-pressed={!muted}
                  className={actionTile}
                >
                  <Icon name={muted ? 'volume-mute' : 'volume-up'} className="size-4" />
                  <span className="truncate">{t('feed.actions.sound')}</span>
                </button>
              ) : null}
              {previewUrl ? (
                <a href={previewUrl} target="_blank" rel="noreferrer noopener" onClick={onOpenSession} className={actionTile}>
                  <Icon name="external-link" className="size-4" />
                  <span className="truncate">{t('feed.actions.preview')}</span>
                </a>
              ) : null}
              {sessionHref ? (
                <a href={sessionHref} onClick={onOpenSession} className={actionTile}>
                  <Icon name="chat-1" className="size-4" />
                  <span className="truncate">{t('feed.actions.session')}</span>
                </a>
              ) : null}
              {onOpenActivity ? (
                <button type="button" onClick={onOpenActivity} aria-label={t('feed.activity.open')} className={actionTile}>
                  <Icon name="pulse" className="size-4" />
                  <span className="truncate">{t('feed.actions.activity')}</span>
                </button>
              ) : null}
              {onRefresh ? (
                <button type="button" onClick={onRefresh} aria-label={t('feed.refresh')} className={actionTile}>
                  <Icon name="refresh" className="size-4" />
                  <span className="truncate">{t('feed.refresh')}</span>
                </button>
              ) : null}
              {onCreateCard ? (
                <button type="button" onClick={onCreateCard} aria-label={t('feed.create.open')} className={actionTile}>
                  <Icon name="add" className="size-4" />
                  <span className="truncate">{t('feed.actions.newCard')}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {details ? (
            <section className="rounded-xl border border-border/50 bg-muted/30">
              <button
                type="button"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((current) => !current)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>{t('feed.sheet.details')}</span>
                <Icon name={detailsOpen ? 'arrow-up-s' : 'arrow-down-s'} className="size-4 shrink-0" />
              </button>
              {detailsOpen ? (
                <div className="flex min-w-0 flex-col gap-3 border-t border-border/40 px-3 py-2.5 break-words">
                  {details}
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 border-b border-border/40 pb-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t('feed.comments.open', { count: messageCount })}
              </span>
              {cardLive?.running ? (
                <span className="text-xs text-muted-foreground">{t('feed.comments.working')}</span>
              ) : null}
            </div>

            {cardLive?.messages.length ? (
              <div className="flex flex-col gap-3">
                {cardLive.messages.map((comment) => (
                  <CommentRow key={comment.id} comment={comment} timeFormat={timeFormat} onOpenTrace={setTraceCommentId} />
                ))}
              </div>
            ) : !cardLive?.logFailed ? (
              <p className="text-sm text-muted-foreground">{t('feed.chat.emptyHint')}</p>
            ) : null}

            {!cardLive?.messages.length && cardLive?.logFailed ? (
              <div className="flex flex-col items-start gap-2">
                <p className="text-sm text-muted-foreground">{t('feed.comments.logFailed')}</p>
                <Button variant="secondary" size="xs" onClick={() => { void poll(targetKey); }}>{t('feed.retry')}</Button>
              </div>
            ) : null}
          </section>
        </div>
      </MobileOverlayPanel>

      <FeedActivitySheet
        open={traceCommentId !== null}
        groupId={traceCommentId}
        fetcher={fetcher}
        onClose={() => setTraceCommentId(null)}
      />
    </>
  );
};