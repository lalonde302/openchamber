import React from 'react';

import { Button } from '@openchamber/ui/components/ui/button';
import { useI18n } from '@openchamber/ui/lib/i18n';

/**
 * Sends one comment. One field, one send: the comment is a message, and what
 * the feed does with it is decided when it is read, not by a switch here. Used
 * by the card's comment sheet and by a thread's reply box; where the comment
 * lands is the caller's decision.
 */
export function CommentComposer({
  label,
  running,
  failed,
  onSend,
  onRunAgent,
}: {
  label: string;
  running: boolean;
  failed: boolean;
  onSend: (text: string) => Promise<void>;
  onRunAgent?: (text: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [text, setText] = React.useState('');
  const [sending, setSending] = React.useState(false);

  const dispatch = async (handler: (value: string) => Promise<void>) => {
    const value = text.trim();
    if (!value || running || sending) return;
    setText('');
    setSending(true);
    try {
      await handler(value);
    } finally {
      setSending(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    await dispatch(onSend);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{label}</span>
        {failed ? <span className="shrink-0 text-xs text-[var(--error-text)]">{t('feed.comments.failed')}</span> : null}
      </div>
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        rows={2}
        placeholder={t('feed.chat.placeholder')}
        className="w-full resize-none rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="flex items-center justify-end gap-2">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">{running ? t('feed.comments.working') : null}</span>
        {onRunAgent ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={running || sending || !text.trim()}
            onClick={() => { void dispatch(onRunAgent); }}
          >
            {t('feed.chat.runAgent')}
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={running || sending || !text.trim()}>
          {t('feed.comments.send')}
        </Button>
      </div>
    </form>
  );
}