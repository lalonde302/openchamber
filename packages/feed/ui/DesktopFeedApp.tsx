import React from 'react';

import { Button } from '@openchamber/ui/components/ui/button';
import { Input } from '@openchamber/ui/components/ui/input';
import { useI18n } from '@openchamber/ui/lib/i18n';
import type { I18nKey } from '@openchamber/ui/lib/i18n';
import { FeedApp } from './FeedApp';
import {
  desktopFeedFetcher,
  feedConnectionStateSchema,
  feedConnectResultSchema,
  type DesktopFeedBridge,
  type FeedConnectionState,
  type FeedConnectCode,
} from './desktopFeed';

const ERROR_KEYS = {
  'invalid-link': 'feed.desktop.error.invalidLink',
  'direct-address-required': 'feed.desktop.error.directAddressRequired',
  'enterprise-mode': 'feed.desktop.error.enterpriseMode',
  'storage-unavailable': 'feed.desktop.error.storageUnavailable',
  'pairing-failed': 'feed.desktop.error.pairingFailed',
  'network-failed': 'feed.desktop.error.networkFailed',
  unknown: 'feed.desktop.error.unknown',
} satisfies Record<FeedConnectCode | 'unknown', I18nKey>;

type DesktopFeedRootProps = {
  bridge: DesktopFeedBridge;
};

/** The connected feed, or the connection gate when no server is active. */
export function DesktopFeedRoot({ bridge }: DesktopFeedRootProps) {
  const { t } = useI18n();
  const [state, setState] = React.useState<FeedConnectionState | null>(null);
  const [errorCode, setErrorCode] = React.useState<FeedConnectCode | 'unknown' | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [link, setLink] = React.useState('');

  React.useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const next = feedConnectionStateSchema.parse(await bridge.getState());
        if (mounted) setState(next);
      } catch {
        if (mounted) setErrorCode('unknown');
      }
    })();
    return () => { mounted = false; };
  }, [bridge]);

  const applyState = (next: FeedConnectionState) => {
    setState(next);
    setErrorCode(null);
  };

  const connect = async (value: string) => {
    setBusy(true);
    setErrorCode(null);
    try {
      const result = feedConnectResultSchema.parse(await bridge.connect(value));
      if (result.ok) {
        applyState(result.state);
        setLink('');
      } else {
        setErrorCode(result.code);
      }
    } catch {
      setErrorCode('unknown');
    } finally {
      setBusy(false);
    }
  };

  const activate = async (id: string) => {
    setBusy(true);
    try {
      applyState(feedConnectionStateSchema.parse(await bridge.activate(id)));
    } catch {
      setErrorCode('unknown');
    } finally {
      setBusy(false);
    }
  };

  const forget = async (id: string) => {
    setBusy(true);
    try {
      applyState(feedConnectionStateSchema.parse(await bridge.forget(id)));
    } catch {
      setErrorCode('unknown');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      applyState(feedConnectionStateSchema.parse(await bridge.disconnect()));
    } catch {
      setErrorCode('unknown');
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return <div className="flex h-full items-center justify-center text-muted-foreground">{t('feed.desktop.loading')}</div>;
  }

  const active = state.servers.find((server) => server.id === state.activeId);
  if (!active) {
    return (
      <DesktopConnectionGate
        state={state}
        errorCode={errorCode}
        busy={busy}
        link={link}
        onLinkChange={setLink}
        onConnect={connect}
        onActivate={activate}
        onForget={forget}
      />
    );
  }

  const mediaFileSrc = (cardId: string): string => `${window.location.origin}/media/${encodeURIComponent(cardId)}`;
  const mediaVideoSrc = (cardId: string): string => `${window.location.origin}/media/${encodeURIComponent(cardId)}/video`;
  const mediaPosterSrc = (cardId: string): string => `${window.location.origin}/media/${encodeURIComponent(cardId)}/poster`;

  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate" title={active.url}>{t('feed.desktop.connectedTo', { url: active.url })}</span>
        <Button variant="ghost" size="sm" onClick={() => void disconnect()} disabled={busy}>{t('feed.desktop.disconnect')}</Button>
      </header>
      <main className="min-h-0 flex-1">
        <FeedApp
          fetcher={desktopFeedFetcher(bridge)}
          mediaFileSrc={mediaFileSrc}
          mediaVideoSrc={mediaVideoSrc}
          mediaPosterSrc={mediaPosterSrc}
        />
      </main>
    </div>
  );
}

type DesktopConnectionGateProps = {
  state: FeedConnectionState;
  errorCode: FeedConnectCode | 'unknown' | null;
  busy: boolean;
  link: string;
  onLinkChange: (value: string) => void;
  onConnect: (link: string) => Promise<void>;
  onActivate: (id: string) => Promise<void>;
  onForget: (id: string) => Promise<void>;
};

function DesktopConnectionGate({ state, errorCode, busy, link, onLinkChange, onConnect, onActivate, onForget }: DesktopConnectionGateProps) {
  const { t } = useI18n();
  const blocked = state.enterprise.enterpriseMode && (state.enterprise.policyError !== null || state.enterprise.allowedFeedServers.length === 0);

  return (
    <div className="mx-auto h-full w-full max-w-xl overflow-y-auto px-6 py-10">
      <h1 className="text-2xl font-semibold">{t('feed.desktop.title')}</h1>

      {state.enterprise.enterpriseMode ? (
        <p className="mt-3 rounded-md border px-3 py-2 text-sm text-muted-foreground">
          {blocked ? t('feed.desktop.enterprise.blocked') : t('feed.desktop.enterprise.pinned')}
        </p>
      ) : null}

      {!state.canStoreSecrets ? (
        <p className="mt-3 rounded-md border border-destructive px-3 py-2 text-sm text-destructive">
          {t('feed.desktop.storageUnavailable')}
        </p>
      ) : null}

      <section className="mt-8 space-y-3">
        <h2 className="text-sm font-medium">{t('feed.desktop.pairing.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('feed.desktop.pairing.help')}</p>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void onConnect(link);
          }}
        >
          <Input
            value={link}
            onChange={(event) => onLinkChange(event.target.value)}
            placeholder={t('feed.desktop.pairing.placeholder')}
            aria-label={t('feed.desktop.pairing.label')}
            disabled={busy || blocked || !state.canStoreSecrets}
          />
          <Button type="submit" disabled={busy || blocked || !state.canStoreSecrets || link.trim().length === 0}>
            {busy ? t('feed.desktop.pairing.working') : t('feed.desktop.pairing.submit')}
          </Button>
        </form>
        {errorCode ? <p className="text-sm text-destructive">{t(ERROR_KEYS[errorCode])}</p> : null}
      </section>

      <section className="mt-8 space-y-2">
        <h2 className="text-sm font-medium">{t('feed.desktop.saved')}</h2>
        {state.servers.length === 0 ? <p className="text-sm text-muted-foreground">{t('feed.desktop.none')}</p> : null}
        {state.servers.map((server) => (
          <div key={server.id} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
            <div className="min-w-0">
              <div className="truncate font-medium">{server.label}</div>
              <div className="truncate text-muted-foreground" title={server.url}>{server.url}</div>
              {server.fingerprint ? (
                <div className="truncate text-muted-foreground">{t('feed.desktop.fingerprint', { fingerprint: server.fingerprint })}</div>
              ) : null}
            </div>
            <div className="flex shrink-0 gap-2">
              <Button variant="outline" size="sm" disabled={busy || blocked} onClick={() => void onActivate(server.id)}>
                {t('feed.desktop.use')}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void onForget(server.id)}>
                {t('feed.desktop.forget')}
              </Button>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}

export function DesktopOnly() {
  const { t } = useI18n();
  return <div className="flex h-full items-center justify-center text-muted-foreground">{t('feed.desktop.desktopOnly')}</div>;
}
