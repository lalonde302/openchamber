import React from 'react';

import { Icon } from '@openchamber/ui/components/icon/Icon';
import { Button } from '@openchamber/ui/components/ui/button';
import { copyTextToClipboard } from '@openchamber/ui/lib/clipboard';
import { feedActivityKindKey } from './feedActivityPresentation';
import { useI18n } from '@openchamber/ui/lib/i18n';
import type { FeedActivityTrace } from './feedData';
import { cn } from '@openchamber/ui/lib/utils';

const PROMPT_CLASS = 'max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/50 bg-surface-subtle p-2 font-mono text-xs text-foreground';

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [state, setState] = React.useState<'idle' | 'copied' | 'failed'>('idle');

  const copy = async () => {
    const result = await copyTextToClipboard(text);
    setState(result.ok ? 'copied' : 'failed');
  };

  return (
    <Button variant="ghost" size="xs" onClick={() => { void copy(); }}>
      <Icon name={state === 'copied' ? 'check' : 'file-copy'} className="size-3" />
      {state === 'copied'
        ? t('feed.activity.copied')
        : state === 'failed'
          ? t('feed.activity.copyFailed')
          : t('feed.activity.copy')}
    </Button>
  );
}

function TraceSection({ label, text, empty }: { label: string; text: string; empty: string }) {
  const { direction } = useI18n();
  const [open, setOpen] = React.useState(false);
  const hasText = text.length > 0;

  return (
    <section className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <Icon
            name={open ? 'arrow-down-s' : direction === 'rtl' ? 'arrow-left-s' : 'arrow-right-s'}
            className="size-3"
          />
          {label}
        </Button>
        {open && hasText ? <CopyButton text={text} /> : null}
      </div>
      {open ? (
        <pre className={PROMPT_CLASS}>{hasText ? text : empty}</pre>
      ) : null}
    </section>
  );
}

function TraceCall({ call, timeFormat }: { call: FeedActivityTrace; timeFormat: Intl.DateTimeFormat }) {
  const { t, locale } = useI18n();
  const seconds = React.useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
    [locale],
  );
  const duration = call.durationMs < 1000
    ? t('feed.activity.durationMs', { ms: call.durationMs })
    : t('feed.activity.durationSeconds', { seconds: seconds.format(call.durationMs / 1000) });
  const model = call.providerID && call.modelID
    ? `${call.providerID}/${call.modelID}`
    : call.modelID || call.providerID || t('feed.activity.noModel');
  const stopped = call.status === 'error' && call.errorCode === 'aborted';

  return (
    <article className="relative flex flex-col gap-2 border-s border-border/50 pb-5 ps-4 last:pb-0">
      <span
        aria-hidden="true"
        className={cn(
          'absolute -start-[3px] top-1.5 size-1.5 rounded-full',
          call.status === 'ok' ? 'bg-border' : stopped ? 'bg-muted-foreground' : 'bg-[var(--status-error)]',
        )}
      />
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-sm font-medium text-foreground">{t(feedActivityKindKey(call.kind))}</span>
        {call.status === 'ok' ? null : (
          <span className={stopped ? 'text-xs text-muted-foreground' : 'text-xs text-[var(--status-error-text)]'}>
            {stopped ? t('feed.activity.aborted') : t('feed.activity.error')}
          </span>
        )}
        <span className="text-xs text-muted-foreground">{timeFormat.format(new Date(call.startedAt))}</span>
        <span className="text-xs text-muted-foreground">{duration}</span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="font-mono">{model}</span>
        {call.inputTruncated ? <span>{t('feed.activity.truncated')}</span> : null}
      </div>
      {call.status === 'error' && call.errorMessage && !call.responseText ? (
        <p className="text-xs text-[var(--status-error-text)]">{call.errorMessage}</p>
      ) : null}
      <TraceSection
        label={t('feed.activity.request')}
        text={call.requestText}
        empty={t('feed.activity.noPrompt')}
      />
      <TraceSection
        label={t('feed.activity.response')}
        text={call.responseText}
        empty={t('feed.activity.emptyBody')}
      />
    </article>
  );
}

/** One processing's calls, oldest first, with the prompt and reply folded away. */
export const FeedTraceView: React.FC<{
  calls: FeedActivityTrace[];
  timeFormat: Intl.DateTimeFormat;
}> = ({ calls, timeFormat }) => (
  <div className="flex flex-col">
    {calls.map((call) => (
      <TraceCall key={call.id} call={call} timeFormat={timeFormat} />
    ))}
  </div>
);
