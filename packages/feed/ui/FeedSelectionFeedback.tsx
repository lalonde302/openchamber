import React from 'react';

import { Button } from '@openchamber/ui/components/ui/button';
import { MobileOverlayPanel } from '@openchamber/ui/components/ui/MobileOverlayPanel';
import { useI18n } from '@openchamber/ui/lib/i18n';
import { runtimeFetch } from '@openchamber/ui/lib/runtime-fetch';
import {
  getFeedSelectionOptions,
  recordFeedSelectionFeedback,
  type FeedCardSelection,
  type FeedFetcher,
  type FeedSelectionOptions,
} from './feedData';

const modelKey = (model: { providerID: string; id: string } | null): string =>
  model && model.providerID && model.id ? `${model.providerID}/${model.id}` : '';

const shortProject = (selection: FeedCardSelection): string =>
  selection.projectLabel
  || selection.directory.split('/').filter(Boolean).at(-1)
  || selection.directory
  || '';

/**
 * The setup line under a card the reader wrote. Keeping it approves the choice
 * for later cards; changing it saves a replacement. The running session is
 * never edited — its first prompt already went out with the original setup.
 */
export const FeedSelectionFeedback: React.FC<{
  cardId: string;
  selection: FeedCardSelection;
  fetcher?: FeedFetcher;
  overlay?: boolean;
}> = ({ cardId, selection, fetcher = runtimeFetch, overlay = false }) => {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [options, setOptions] = React.useState<FeedSelectionOptions | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [projectId, setProjectId] = React.useState(selection.projectId);
  const [model, setModel] = React.useState(modelKey(selection.model));
  const [agent, setAgent] = React.useState(selection.agent?.id ?? '');

  const load = React.useCallback(async (id: string) => {
    setLoadFailed(false);
    try {
      setOptions(await getFeedSelectionOptions(fetcher, id));
    } catch {
      setLoadFailed(true);
    }
  }, [fetcher]);

  const openChange = () => {
    setFailed(false);
    setSaved(false);
    setProjectId(selection.projectId);
    setModel(modelKey(selection.model));
    setAgent(selection.agent?.id ?? '');
    setOptions(null);
    setOpen(true);
    void load(selection.projectId);
  };

  const changeProject = (id: string) => {
    setProjectId(id);
    setModel('');
    setAgent('');
    setOptions(null);
    void load(id);
  };

  const save = async (kept: boolean, value: FeedCardSelection) => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    setSaved(false);
    try {
      await recordFeedSelectionFeedback(fetcher, cardId, { kept, selection: value });
      setSaved(true);
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const keep = () => { void save(true, selection); };
  const saveChange = () => {
    if (!options) return;
    const project = options.projects.find((entry) => entry.id === projectId);
    const chosenModel = options.models.find((entry) => modelKey(entry) === model) ?? null;
    const chosenAgent = options.agents.find((entry) => entry.id === agent) ?? null;
    void save(false, {
      projectId,
      directory: project?.directory ?? options.selection.directory,
      projectLabel: project?.label ?? '',
      model: chosenModel,
      agent: chosenAgent,
    });
  };

  const textClass = overlay
    ? 'text-white/75 [text-shadow:0_1px_3px_rgb(0_0_0_/_0.5)]'
    : 'text-muted-foreground';
  const linkClass = overlay
    ? 'hover:underline decoration-white/40 underline-offset-2'
    : 'hover:underline underline-offset-2';
  const label = shortProject(selection) || t('feed.selection.default');

  return (
    <>
      <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${textClass}`}>
        <span>
          {t('feed.card.selection', {
            project: label,
            agent: selection.agent?.name || selection.agent?.id || t('feed.selection.default'),
            model: selection.model ? modelKey(selection.model) : t('feed.selection.default'),
          })}
        </span>
        <button type="button" className={linkClass} onClick={keep}>
          {t('feed.card.selection.keep')}
        </button>
        <button type="button" className={linkClass} onClick={openChange}>
          {t('feed.card.selection.change')}
        </button>
        {saved ? <span>{t('feed.card.selection.saved')}</span> : null}
        {failed ? <span className="text-[var(--error-text)]">{t('feed.selection.saveFailed')}</span> : null}
      </div>
      <MobileOverlayPanel
        open={open}
        title={t('feed.selection.title')}
        onClose={() => setOpen(false)}
        footer={(
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>{t('feed.back')}</Button>
            <Button size="sm" disabled={saving || !options || loadFailed} onClick={saveChange}>
              {saving ? t('feed.selection.saving') : t('feed.selection.save')}
            </Button>
          </div>
        )}
      >
        <div className="flex flex-col gap-3 px-2 py-3">
          <p className="text-sm text-muted-foreground">{t('feed.selection.body')}</p>
          {loadFailed ? (
            <p className="text-xs text-[var(--error-text)]">{t('feed.selection.loadFailed')}</p>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t('feed.selection.project')}</span>
            <select
              value={projectId}
              onChange={(event) => changeProject(event.target.value)}
              className="rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm text-foreground"
            >
              <option value="">{t('feed.selection.default')}</option>
              {(options?.projects ?? []).map((entry) => (
                <option key={entry.id} value={entry.id}>{entry.label || entry.directory}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t('feed.selection.model')}</span>
            <select
              value={model}
              onChange={(event) => setModel(event.target.value)}
              className="rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm text-foreground"
            >
              <option value="">{t('feed.selection.default')}</option>
              {(options?.models ?? []).map((entry) => (
                <option key={modelKey(entry)} value={modelKey(entry)}>
                  {entry.label || modelKey(entry)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t('feed.selection.agent')}</span>
            <select
              value={agent}
              onChange={(event) => setAgent(event.target.value)}
              className="rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm text-foreground"
            >
              <option value="">{t('feed.selection.default')}</option>
              {(options?.agents ?? []).map((entry) => (
                <option key={entry.id} value={entry.id}>{entry.name || entry.id}</option>
              ))}
            </select>
          </label>
        </div>
      </MobileOverlayPanel>
    </>
  );
};
