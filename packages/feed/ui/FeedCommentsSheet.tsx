import React from 'react';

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
 * The comments of a card, and only those. It is a sheet rather than a block
 * inside the card because the card is a single scroll stop: anything long
 * enough to read belongs on its own surface, over the card, where it can scroll
 * without fighting the snap scroller.
 *
 * The comment thread has a life of its own: a sent comment may be answered by
 * the feed, or run in the session behind the card. The run is provenance on the
 * comment, not a conversation mirrored in here; what comes of it reaches the
 * card through its own lifecycle.
 */
export const FeedCommentsSheet: React.FC<{
  open: boolean;
  cardId: string;
  card?: FeedCard | null;
  onCards?: (page: FeedCardPage | undefined) => void;
  onClose: () => void;
  fetcher?: FeedFetcher;
}> = ({ open, cardId, card = null, onCards, onClose, fetcher = runtimeFetch }) => {
  const { t, locale } = useI18n();
  const [live, setLive] = React.useState<Record<string, LiveState>>({});
  const [traceCommentId, setTraceCommentId] = React.useState<string | null>(null);
  const timers = React.useRef(new Map<string, number>());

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
    void poll(CARD_TARGET).then((result) => {
      if (!cancelled && result?.running) startPoll(CARD_TARGET);
    });
    return () => {
      cancelled = true;
    };
  }, [open, cardId, poll, startPoll]);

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

  const cardLive = live[CARD_TARGET];
  const cardTitle = card?.title || card?.goal?.objectiveExcerpt || card?.sessionTitle || t('feed.chat.title');
  const previewUrl = card && typeof card.preview?.url === 'string' && /^https?:\/\//.test(card.preview.url)
    ? card.preview.url
    : null;

  return (
    <>
      <MobileOverlayPanel
        open={open}
        title={cardTitle}
        onClose={onClose}
        contentMaxHeightClassName="max-h-[min(80vh,720px)]"
        footer={(
          <CommentComposer
            label={card?.directoryLabel || t('feed.comments.onCard')}
            running={cardLive?.running ?? false}
            failed={cardLive?.failed ?? false}
            onSend={(text) => send(CARD_TARGET, text, 'chat')}
            onRunAgent={(text) => send(CARD_TARGET, text, 'agent')}
          />
        )}
      >
        {previewUrl ? (
          <div className="flex items-center justify-between gap-2 border-b border-border/40 px-2 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {[card?.preview?.branch, card?.preview?.commitSha?.slice(0, 7)].filter(Boolean).join(' · ') || previewUrl}
            </span>
            <a href={previewUrl} target="_blank" rel="noreferrer noopener" className="shrink-0 font-medium text-foreground hover:underline">
              {t('feed.actions.preview')}
            </a>
          </div>
        ) : null}

        {cardLive?.messages.length ? (
          <section className="flex flex-col gap-3 px-2 py-3">
            {cardLive.messages.map((comment) => (
              <CommentRow key={comment.id} comment={comment} timeFormat={timeFormat} onOpenTrace={setTraceCommentId} />
            ))}
          </section>
        ) : !cardLive?.logFailed ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">{t('feed.chat.emptyHint')}</p>
        ) : null}

        {!cardLive?.messages.length && cardLive?.logFailed ? (
          <div className="flex flex-col items-start gap-2 px-2 py-3">
            <p className="text-sm text-muted-foreground">{t('feed.comments.logFailed')}</p>
            <Button variant="secondary" size="xs" onClick={() => { void poll(CARD_TARGET); }}>{t('feed.retry')}</Button>
          </div>
        ) : null}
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