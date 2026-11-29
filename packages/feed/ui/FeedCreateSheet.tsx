import React from 'react';

import { Button } from '@openchamber/ui/components/ui/button';
import { MobileOverlayPanel } from '@openchamber/ui/components/ui/MobileOverlayPanel';
import { useI18n } from '@openchamber/ui/lib/i18n';
import { runtimeFetch } from '@openchamber/ui/lib/runtime-fetch';
import {
  createFeedCard,
  FeedRequestError,
  type FeedCardCreated,
  type FeedFetcher,
} from './feedData';

/** The server refuses a longer note; the field stops the reader before that. */
const CREATE_CONTEXT_MAX = 4000;

/**
 * Writes one card from anything the reader typed. The note is the whole brief:
 * the server decides what the card says. A failed creation keeps the note so a
 * retry does not need it retyped; a created one closes the sheet and the feed
 * jumps to the card.
 */
export const FeedCreateSheet: React.FC<{
  open: boolean;
  onClose: () => void;
  onCreated: (created: FeedCardCreated) => void;
  fetcher?: FeedFetcher;
}> = ({ open, onClose, onCreated, fetcher = runtimeFetch }) => {
  const { t } = useI18n();
  const [context, setContext] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [noModel, setNoModel] = React.useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = context.trim();
    if (!value || sending) return;
    setSending(true);
    setFailed(false);
    setNoModel(false);
    try {
      onCreated(await createFeedCard(fetcher, value));
      setContext('');
      onClose();
    } catch (error) {
      setFailed(true);
      setNoModel(error instanceof FeedRequestError && error.code === 'small-model-unavailable');
    } finally {
      setSending(false);
    }
  };

  return (
    <MobileOverlayPanel
      open={open}
      title={t('feed.create.title')}
      onClose={onClose}
      footer={(
        <form onSubmit={submit} className="flex items-center justify-end gap-2">
          {failed ? (
            <span className="min-w-0 flex-1 text-xs text-[var(--error-text)]">
              {noModel ? t('feed.create.noModel') : t('feed.create.failed')}
            </span>
          ) : null}
          <Button type="submit" size="sm" disabled={sending || !context.trim()}>
            {sending ? t('feed.create.creating') : t('feed.create.submit')}
          </Button>
        </form>
      )}
    >
      <div className="flex flex-col gap-2 px-2 py-3">
        <p className="text-sm text-muted-foreground">{t('feed.create.body')}</p>
        <textarea
          value={context}
          onChange={(event) => setContext(event.target.value)}
          rows={5}
          maxLength={CREATE_CONTEXT_MAX}
          autoFocus
          aria-label={t('feed.create.label')}
          placeholder={t('feed.create.placeholder')}
          className="w-full resize-none rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
    </MobileOverlayPanel>
  );
};