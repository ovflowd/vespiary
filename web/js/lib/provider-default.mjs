/**
 * A provider's own model and effort, which a run takes when nothing else
 * chose one. Admins save them in the `providers` settings.
 */

import { forgetProviderModels } from './provider-models.mjs';
import { loadSection, patchSection } from './settings.mjs';

/** @import { Catalogue } from './model-choices.mjs' */

/** @typedef {{ model: string, effort: string }} ProviderDefault */

/** Providers whose settings have a level of their own. */
const WITH_EFFORT = new Set(['claude', 'codex']);
/** Providers whose CLI takes over when their `model` setting is empty. */
const WITH_MODEL = new Set(['copilot', 'grok']);

/**
 * @param {Catalogue | null | undefined} known - The provider's defaults
 * @returns {ProviderDefault} What is saved, empty where nothing is
 */
export const savedDefault = known => ({
  model: known?.preferredModels?.[0] ?? known?.defaults?.model ?? '',
  effort: known?.defaults?.effort ?? '',
});

/**
 * @param {string} provider - Provider id
 * @param {Catalogue | null | undefined} known - Its defaults
 * @returns {boolean} Whether there is a saved default to clear
 */
export const clearable = (provider, known) =>
  Boolean(
    known?.preferredModels?.length ||
    known?.defaults?.effort ||
    (WITH_MODEL.has(provider) && known?.defaults?.model)
  );

/**
 * @param {string} provider - Provider id
 * @param {(settings: any) => Record<string, unknown>} change - What to patch
 * @returns {Promise<void>}
 */
const save = async (provider, change) => {
  const { value, version } = await loadSection('providers');
  await patchSection(
    'providers',
    { [provider]: change(value[provider] ?? {}) },
    version
  );
  forgetProviderModels();
};

/**
 * Keeps what was not chosen. The model goes first among the preferred ones.
 * @param {string} provider - Provider id
 * @param {ProviderDefault} chosen - Empty where nothing was
 * @returns {Promise<void>}
 */
export const saveProviderDefault = (provider, { model, effort }) =>
  save(provider, ({ preferredModels = [] }) => ({
    ...(model && {
      preferredModels: [
        model,
        ...preferredModels.filter((/** @type {string} */ id) => id !== model),
      ],
    }),
    ...(effort && WITH_EFFORT.has(provider) && { defaultEffort: effort }),
  }));

/**
 * @param {string} provider - Provider id
 * @returns {Promise<void>}
 */
export const clearProviderDefault = provider =>
  save(provider, () => ({
    preferredModels: [],
    ...(WITH_EFFORT.has(provider) && { defaultEffort: null }),
    ...(WITH_MODEL.has(provider) && { model: null }),
  }));
