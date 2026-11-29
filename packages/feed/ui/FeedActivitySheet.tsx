import React from 'react';

import { Icon } from '@openchamber/ui/components/icon/Icon';
import type { IconName } from '@openchamber/ui/components/icon/icons';
import { Button } from '@openchamber/ui/components/ui/button';
import { MobileOverlayPanel } from '@openchamber/ui/components/ui/MobileOverlayPanel';
import { useConfirmDialog } from '@openchamber/ui/components/ui/confirm-dialog';
import { useI18n } from '@openchamber/ui/lib/i18n';
import type { I18nKey, I18nParams } from '@openchamber/ui/lib/i18n';
import { cn } from '@openchamber/ui/lib/utils';
import { feedActivityKindKey } from './feedActivityPresentation';
import { runtimeFetch } from '@openchamber/ui/lib/runtime-fetch';
import {
  clearFeedActivity,
  FeedRequestError,
  readFeedActivity,
  readFeedActivityGroup,
  type FeedActivityGroup,
  type FeedActivitySummary,
  type FeedActivityKind,
  type FeedActivityTrace,
  type FeedFetcher,
} from './feedData';

import { FeedTraceView } from './FeedTraceView';

const PAGE_SIZE = 50;

type FilterKey = 'all' | 'comments' | 'cards' | 'delegation';

const FILTERS: readonly FilterKey[] = ['all', 'comments', 'cards', 'delegation'];

const FILTER_KINDS = {
  all: null,
  comments: ['intent', 'answer'],
  cards: ['update', 'threads', 'ideas', 'authored'],
  delegation: ['delegation-gate', 'delegation-synthesis'],
} satisfies Record<FilterKey, FeedActivityKind[] | null>;

const FILTER_LABEL_KEYS = {
  all: 'feed.activity.filter.all',
  comments: 'feed.activity.filter.comments',
  cards: 'feed.activity.filter.cards',
  delegation: 'feed.activity.filter.delegation',
} as const satisfies Record<FilterKey, I18nKey>;

type ActivityFamily = Exclude<FilterKey, 'all'>;

const FAMILY_ICONS = {
  comments: 'chat-3',
  cards: 'file-text',
  delegation: 'git-merge',
} as const satisfies Record<ActivityFamily, IconName>;

/** The node icon follows the call family, so a timeline row reads at a glance. */
const familyFor = (kinds: FeedActivityKind[]): ActivityFamily => {
  if (kinds.some((kind) => kind === 'intent' || kind === 'answer')) return 'comments';
  if (kinds.some((kind) => kind === 'delegation-gate' || kind === 'delegation-synthesis')) return 'delegation';
  return 'cards';
};

type ActivityDay = {
  key: string;
  label: string;
  groups: FeedActivitySummary[];
};

const dayKey = (timestamp: number): string => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
};

type TraceState =
  | { phase: 'loading' }
  | { phase: 'failed' }
  | { phase: 'missing' }
  | { phase: 'ready'; group: FeedActivityGroup; calls: FeedActivityTrace[] };

const durationLabel = (
  durationMs: number,
  t: (key: I18nKey, params?: I18nParams) => string,
  seconds: Intl.NumberFormat,
): string => durationMs < 1000
  ? t('feed.activity.durationMs', { ms: durationMs })
  : t('feed.activity.durationSeconds', { seconds: seconds.format(durationMs / 1000) });

/**
 * The feed's processing log, laid out as a horizontal timeline with a date
 * marker at the start of each local day. Each node shows a stored summary, and
 * its trace expands below to expose the exact prompts and replies behind it.
 * The header opens the active card's log; a comment opens its own group.
 */
export const FeedActivitySheet: React.FC<{
  open: boolean;
  onClose: () => void;
  fetcher?: FeedFetcher;
  /** The card whose processings the header panel shows. */
  cardId?: string | null;
  /** A comment's processing to show alone, instead of the card's log. */
  groupId?: string | null;
}> = ({ open, onClose, fetcher = runtimeFetch, cardId = null, groupId = null }) => {
  const { t, locale, direction } = useI18n();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const focused = Boolean(groupId);

  const [groups, setGroups] = React.useState<FeedActivitySummary[] | null>(null);
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [listPhase, setListPhase] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [filter, setFilter] = React.useState<FilterKey>('all');
  const [expandedGroupId, setExpandedGroupId] = React.useState<string | null>(null);
  const [traces, setTraces] = React.useState<Record<string, TraceState>>({});
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [moreFailed, setMoreFailed] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);
  const [clearFailed, setClearFailed] = React.useState(false);

  const listSeq = React.useRef(0);
  const groupSeq = React.useRef(new Map<string, number>());
  const timelineRef = React.useRef<HTMLOListElement>(null);

  const timeFormat = React.useMemo(
    () => new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    }),
    [locale],
  );
  const dayFormat = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }),
    [locale],
  );
  const timeOnlyFormat = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', second: '2-digit' }),
    [locale],
  );
  const seconds = React.useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
    [locale],
  );

  const days = React.useMemo(() => {
    const result: ActivityDay[] = [];
    for (const group of groups ?? []) {
      const key = dayKey(group.startedAt);
      let day = result[result.length - 1];
      if (!day || day.key !== key) {
        day = { key, label: dayFormat.format(new Date(group.startedAt)), groups: [] };
        result.push(day);
      }
      day.groups.push(group);
    }
    return result;
  }, [groups, dayFormat]);

  const loadGroup = React.useCallback(async (id: string) => {
    const seq = (groupSeq.current.get(id) ?? 0) + 1;
    groupSeq.current.set(id, seq);
    setTraces((prev) => ({ ...prev, [id]: { phase: 'loading' } }));
    try {
      const result = await readFeedActivityGroup(fetcher, id);
      if (groupSeq.current.get(id) !== seq) return;
      setTraces((prev) => ({ ...prev, [id]: { phase: 'ready', ...result } }));
    } catch (error) {
      if (groupSeq.current.get(id) !== seq) return;
      const missing = error instanceof FeedRequestError && error.code === 'trace-not-found';
      setTraces((prev) => ({ ...prev, [id]: { phase: missing ? 'missing' : 'failed' } }));
    }
  }, [fetcher]);

  const loadList = React.useCallback(async () => {
    const seq = ++listSeq.current;
    setGroups(null);
    setNextCursor(null);
    setLoadingMore(false);
    setMoreFailed(false);
    setListPhase('loading');
    try {
      const page = await readFeedActivity(fetcher, {
        limit: PAGE_SIZE,
        kinds: FILTER_KINDS[filter] ?? undefined,
        cardId,
      });
      if (seq !== listSeq.current) return;
      setGroups(page.groups);
      setNextCursor(page.nextCursor);
      setListPhase('ready');
    } catch {
      if (seq !== listSeq.current) return;
      setListPhase('failed');
    }
  }, [fetcher, filter, cardId]);

  React.useEffect(() => {
    if (!open) return;
    setExpandedGroupId(null);
    setClearFailed(false);
    if (groupId) {
      setTraces((prev) => {
        const next = { ...prev };
        delete next[groupId];
        return next;
      });
      void loadGroup(groupId);
      return;
    }
    void loadList();
  }, [open, groupId, loadGroup, loadList]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const seq = listSeq.current;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const page = await readFeedActivity(fetcher, {
        limit: PAGE_SIZE,
        before: nextCursor,
        kinds: FILTER_KINDS[filter] ?? undefined,
        cardId,
      });
      if (seq !== listSeq.current) return;
      setGroups((prev) => [...(prev ?? []), ...page.groups]);
      setNextCursor(page.nextCursor);
    } catch {
      if (seq === listSeq.current) setMoreFailed(true);
    } finally {
      if (seq === listSeq.current) setLoadingMore(false);
    }
  };

  const toggleGroup = (id: string) => {
    if (expandedGroupId === id) {
      setExpandedGroupId(null);
      return;
    }
    setExpandedGroupId(id);
    if (!traces[id]) void loadGroup(id);
  };

  // RTL timelines run toward negative scrollLeft, so the visible order still
  // moves forward with the same button on both directions.
  const scrollTimeline = (forward: boolean) => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    const step = timeline.clientWidth * 0.8;
    const offset = (forward ? 1 : -1) * (direction === 'rtl' ? -step : step);
    timeline.scrollBy({ left: offset, behavior: 'auto' });
  };

  const clear = async () => {
    const confirmed = await confirm({
      title: t('feed.activity.clearTitle'),
      message: t('feed.activity.clearMessage'),
      action: t('feed.activity.clearAction'),
      destructive: true,
    });
    if (!confirmed) return;
    const seq = listSeq.current;
    setClearing(true);
    setClearFailed(false);
    try {
      await clearFeedActivity(fetcher, cardId);
      if (seq !== listSeq.current) return;
      setGroups([]);
      setNextCursor(null);
      setListPhase('ready');
      setTraces({});
      setExpandedGroupId(null);
    } catch {
      if (seq === listSeq.current) setClearFailed(true);
    } finally {
      setClearing(false);
    }
  };

  const renderTrace = (id: string, state: TraceState | undefined) => {
    if (!state || state.phase === 'loading') {
      return <p className="px-2 py-2 text-sm text-muted-foreground">{t('feed.activity.loading')}</p>;
    }
    if (state.phase === 'missing') {
      return <p className="px-2 py-2 text-sm text-muted-foreground">{t('feed.activity.noTrace')}</p>;
    }
    if (state.phase === 'failed') {
      return (
        <div className="flex flex-col items-start gap-2 px-2 py-2">
          <p className="text-sm text-muted-foreground">{t('feed.activity.traceFailed')}</p>
          <Button variant="secondary" size="xs" onClick={() => { void loadGroup(id); }}>
            {t('feed.retry')}
          </Button>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-3 px-2 pb-3 pt-2">
        <div className="flex flex-col gap-1 border-b border-border/40 pb-2">
          {state.group.subject ? (
            <p className="text-sm font-medium text-foreground">{state.group.subject}</p>
          ) : (
            <p className="text-sm font-medium text-foreground">{t(state.group.summaryKey)}</p>
          )}
          {state.group.detail ? (
            <p className="text-xs text-muted-foreground">
              <span className="font-medium">{t('feed.activity.response')}: </span>
              {state.group.detail}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {state.group.label || t('feed.activity.unknownSubject')}
          </p>
          <p className="text-xs text-muted-foreground">
            {state.calls.length === 1
              ? t('feed.activity.oneCall')
              : t('feed.activity.callCount', { count: state.calls.length })}
          </p>
        </div>
        <FeedTraceView calls={state.calls} timeFormat={timeFormat} />
      </div>
    );
  };

  const focusedTrace = groupId ? traces[groupId] : undefined;
  const footer = focused ? (
    <p className="px-1 text-xs text-muted-foreground">{t('feed.activity.storageNote')}</p>
  ) : (
    <div className="flex items-center justify-between gap-3">
      <p className={clearFailed ? 'text-xs text-[var(--status-error-text)]' : 'text-xs text-muted-foreground'}>
        {clearFailed ? t('feed.activity.clearFailed') : t('feed.activity.storageNote')}
      </p>
      <Button
        variant="ghost"
        size="xs"
        disabled={clearing || (groups?.length ?? 0) === 0}
        onClick={() => { void clear(); }}
      >
        <Icon name="delete-bin" className="size-3" />
        {t('feed.activity.clear')}
      </Button>
    </div>
  );

  return (
    <>
      <MobileOverlayPanel
        open={open}
        onClose={onClose}
        title={focused ? t('feed.activity.trace') : t('feed.activity.title')}
        contentMaxHeightClassName="max-h-[min(88vh,820px)]"
        footer={footer}
      >
        {focused ? (
          groupId ? renderTrace(groupId, focusedTrace) : null
        ) : (
          <div className="flex flex-col">
            <p className="px-2 pb-2 text-xs text-muted-foreground">{t('feed.activity.subtitle')}</p>
            <div className="flex flex-wrap gap-1.5 px-2 pb-3">
              {FILTERS.map((key) => (
                <Button
                  key={key}
                  variant="chip"
                  size="xs"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {t(FILTER_LABEL_KEYS[key])}
                </Button>
              ))}
            </div>

            {listPhase === 'loading' ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{t('feed.activity.loading')}</p>
            ) : null}

            {listPhase === 'failed' ? (
              <div className="flex flex-col items-start gap-2 px-2 py-3">
                <p className="text-sm text-muted-foreground">{t('feed.activity.failed')}</p>
                <Button variant="secondary" size="xs" onClick={() => { void loadList(); }}>
                  {t('feed.retry')}
                </Button>
              </div>
            ) : null}

            {listPhase === 'ready' && groups?.length === 0 ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">
                {filter === 'all' ? t('feed.activity.empty') : t('feed.activity.emptyFiltered')}
              </p>
            ) : null}

            {groups && groups.length > 0 ? (
              <>
                <div className="flex justify-end gap-1 px-2 pb-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={t('feed.activity.previous')}
                    onClick={() => scrollTimeline(false)}
                  >
                    <Icon name={direction === 'rtl' ? 'arrow-right-s' : 'arrow-left-s'} className="size-3" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={t('feed.activity.next')}
                    onClick={() => scrollTimeline(true)}
                  >
                    <Icon name={direction === 'rtl' ? 'arrow-left-s' : 'arrow-right-s'} className="size-3" />
                  </Button>
                </div>
                <div className="relative">
                  <span aria-hidden="true" className="absolute inset-x-2 top-7 h-px bg-border/60" />
                  <ol
                    ref={timelineRef}
                    data-feed-activity-timeline
                    aria-label={t('feed.activity.title')}
                    className="relative flex snap-x snap-mandatory gap-3 overflow-x-auto px-2 pb-3 pt-8"
                  >
                    {days.map((day) => day.groups.map((group, indexInDay) => {
                      const expanded = expandedGroupId === group.groupId;
                      const stopped = group.status === 'error' && group.errorCode === 'aborted';
                      const startedAt = new Date(group.startedAt);
                      return (
                        <li key={group.groupId} className="relative w-64 shrink-0 snap-start">
                          {indexInDay === 0 ? (
                            <span className="absolute -top-7 start-0 text-xs font-medium text-muted-foreground">
                              {day.label}
                            </span>
                          ) : null}
                          <span
                            aria-hidden="true"
                            className={cn(
                              'absolute -top-[14px] start-5 z-10 flex size-5 items-center justify-center rounded-full border bg-surface-elevated text-muted-foreground',
                              expanded && 'border-interactive-selection bg-interactive-selection text-interactive-selection-foreground',
                              group.status === 'error' && !stopped && 'border-[var(--status-error)] text-[var(--status-error-text)]',
                              stopped && 'border-border',
                            )}
                          >
                            <Icon name={FAMILY_ICONS[familyFor(group.kinds)]} className="size-3" />
                          </span>
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleGroup(group.groupId)}
                            className={cn(
                              'flex w-full flex-col gap-1.5 rounded-lg border border-border/60 bg-surface-elevated px-3 py-2 text-start hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                              expanded && 'border-interactive-selection',
                            )}
                          >
                            <span className="flex w-full items-start justify-between gap-2">
                              <span className="min-w-0 flex-1">
                                {group.subject ? (
                                  <>
                                    <span className="line-clamp-2 text-sm font-medium text-foreground">{group.subject}</span>
                                    {group.detail ? (
                                      <span className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                                        <span className="font-medium">{t('feed.activity.response')}: </span>
                                        {group.detail}
                                      </span>
                                    ) : null}
                                    <span className="mt-1 block text-[11px] text-muted-foreground">
                                      {t(group.summaryKey)}
                                    </span>
                                  </>
                                ) : (
                                  <span className="text-sm font-medium text-foreground">{t(group.summaryKey)}</span>
                                )}
                              </span>
                              <Icon
                                name={expanded ? 'arrow-down-s' : direction === 'rtl' ? 'arrow-left-s' : 'arrow-right-s'}
                                className="mt-0.5 size-3 shrink-0 text-muted-foreground"
                              />
                            </span>
                            <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                              <time dateTime={startedAt.toISOString()}>{timeOnlyFormat.format(startedAt)}</time>
                              <span>{durationLabel(group.durationMs, t, seconds)}</span>
                              <span>
                                {group.callCount === 1
                                  ? t('feed.activity.oneCall')
                                  : t('feed.activity.callCount', { count: group.callCount })}
                              </span>
                              <span className="min-w-0 truncate">
                                {group.kinds.map((kind) => t(feedActivityKindKey(kind))).join(', ')}
                              </span>
                              {group.label ? <span className="min-w-0 truncate">{group.label}</span> : null}
                              {group.status === 'error' ? (
                                <span className={stopped ? '' : 'text-[var(--status-error-text)]'}>
                                  {stopped ? t('feed.activity.aborted') : t('feed.activity.error')}
                                </span>
                              ) : null}
                            </span>
                          </button>
                          {expanded ? renderTrace(group.groupId, traces[group.groupId]) : null}
                        </li>
                      );
                    }))}
                  </ol>
                </div>
              </>
            ) : null}

            {nextCursor ? (
              <div className="flex flex-col items-start gap-2 px-2 py-3">
                {moreFailed ? (
                  <p className="text-xs text-[var(--status-error-text)]">{t('feed.activity.moreFailed')}</p>
                ) : null}
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={loadingMore}
                  onClick={() => { void loadMore(); }}
                >
                  {loadingMore ? t('feed.activity.loading') : t('feed.activity.loadMore')}
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </MobileOverlayPanel>
      {confirmDialog}
    </>
  );
};
