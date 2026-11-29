// The setup a card's session started with. Stored with the card so the feed can
// show what was chosen and offer a correction for later cards.

import { asNonEmptyString, isPlainObject } from './guards.js';

const MAX_SELECTION_PATH_CHARS = 512;
const MAX_SELECTION_LABEL_CHARS = 160;

/** The wire shape is untrusted, so every field is bounded before it is stored. */
export const normalizeSelection = (value) => {
  if (!isPlainObject(value)) return null;
  const projectId = asNonEmptyString(value.projectId) ?? '';
  const directory = asNonEmptyString(value.directory) ?? '';
  if (!projectId && !directory) return null;
  if (directory.length > MAX_SELECTION_PATH_CHARS) return null;
  const model = isPlainObject(value.model)
    ? {
      providerID: (asNonEmptyString(value.model.providerID) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
      id: (asNonEmptyString(value.model.id) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
      label: (asNonEmptyString(value.model.label) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
    }
    : null;
  const agent = isPlainObject(value.agent)
    ? {
      id: (asNonEmptyString(value.agent.id) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
      name: (asNonEmptyString(value.agent.name) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
    }
    : null;
  return {
    projectId,
    directory,
    projectLabel: (asNonEmptyString(value.projectLabel) ?? '').slice(0, MAX_SELECTION_LABEL_CHARS),
    model: model && (model.providerID || model.id) ? model : null,
    agent: agent?.id ? agent : null,
  };
};

export const selectionForPrompt = (selection) => {
  if (!selection) return 'defaults';
  const project = selection.projectLabel || selection.directory.split('/').filter(Boolean).at(-1) || selection.directory;
  const model = selection.model ? `${selection.model.providerID}/${selection.model.id}` : 'default model';
  const agent = selection.agent?.id || 'default agent';
  return `${project} · ${agent} · ${model}`;
};
