import { invalid } from '#core/errors.mjs';

import { LOCAL_PROVIDER_IDS } from './constants.mjs';
import { mergePatch } from './merge-patch.mjs';
import { isPlainObject } from './plain-object.mjs';
import {
  applyAccountPatch,
  orchestratorSchema,
  providersSchema,
  swarmSchema,
} from './sections/agents.mjs';
import { clusterSchema } from './sections/cluster.mjs';
import { gitPolicySchema } from './sections/git-policy.mjs';
import { landingSchema } from './sections/landing.mjs';
import { mergeQueueSchema } from './sections/merge-queue.mjs';
import { messagingSchema } from './sections/messaging.mjs';
import { requestSettingsSchema } from './sections/requests.mjs';
import { runnersSchema } from './sections/runners.mjs';
import {
  dashboardSchema,
  executorSchema,
  instanceSchema,
  janitorSchema,
  securitySchema,
} from './sections/system.mjs';
import { updatesSchema } from './sections/updates.mjs';

/** @import { Settings, SettingsSection, ValuePath } from './types.d.ts' */

export const SECTION_SCHEMAS = Object.freeze({
  instance: instanceSchema,
  orchestrator: orchestratorSchema,
  swarm: swarmSchema,
  providers: providersSchema,
  messaging: messagingSchema,
  dashboard: dashboardSchema,
  executor: executorSchema,
  gitPolicy: gitPolicySchema,
  mergeQueue: mergeQueueSchema,
  landing: landingSchema,
  security: securitySchema,
  janitor: janitorSchema,
  runners: runnersSchema,
  updates: updatesSchema,
  cluster: clusterSchema,
  requests: requestSettingsSchema,
});

export const SETTINGS_SECTIONS = /** @type {SettingsSection[]} */ (
  Object.keys(SECTION_SCHEMAS)
);

/**
 * Whether a name is one of the settings sections.
 *
 * @param {string} section - The candidate name
 * @returns {section is SettingsSection} True for a known section
 */
export const isSettingsSection = section =>
  Object.hasOwn(SECTION_SCHEMAS, section);

/**
 * Narrows a name to a settings section, or throws `E_INVALID`.
 *
 * @param {string} section - The candidate name
 * @returns {SettingsSection} The section
 */
export const assertSection = section => {
  if (!isSettingsSection(section)) {
    throw invalid(
      `unknown settings section ${JSON.stringify(section)} (one of ${SETTINGS_SECTIONS.join(', ')})`
    );
  }

  return section;
};

/**
 * Every section with all its defaults, as a fresh install has them.
 *
 * @returns {Settings} The default settings
 */
export const defaultSettings = () =>
  /** @type {Settings} */ (
    Object.fromEntries(
      SETTINGS_SECTIONS.map(section => [
        section,
        SECTION_SCHEMAS[section].parse(undefined),
      ])
    )
  );

/**
 * Paths inside a section's value that hold secrets, so the settings service
 * can swap plaintext for refs.
 *
 * @param {string} section - The section name
 * @param {any} value - The section's value (or a patch of it)
 * @returns {ValuePath[]} Key paths of the secret fields present in `value`
 */
export const secretPaths = (section, value) => {
  if (section !== 'messaging' || !value || typeof value !== 'object') {
    return [];
  }

  const channels = Array.isArray(value.channels) ? value.channels : [];
  /** @type {ValuePath[]} */
  const paths = channels.flatMap(
    (/** @type {any} */ channel, /** @type {number} */ index) =>
      channel?.secrets && typeof channel.secrets === 'object'
        ? Object.keys(channel.secrets).map(key => [
            'channels',
            index,
            'secrets',
            key,
          ])
        : []
  );

  if (value.voice?.openai && Object.hasOwn(value.voice.openai, 'apiKey')) {
    paths.push(['voice', 'openai', 'apiKey']);
  }

  return paths;
};

/** @param {SettingsSection} section - Section being updated
 * @param {any} current - Stored settings
 * @param {unknown} patch - User edits
 * @returns {unknown} The section value after applying the schema-aware patch.
 */
export function mergeSection(section, current, patch) {
  const schema = SECTION_SCHEMAS[section];
  if (section === 'providers' && isPlainObject(patch)) {
    return mergeProviders(current, patch);
  }
  if (
    (section !== 'orchestrator' && section !== 'swarm') ||
    !isPlainObject(patch)
  ) {
    return mergePatch(current, patch, schema);
  }
  const changes = { ...patch };
  applyAccountPatch(current, changes);
  if (
    section === 'swarm' &&
    (changes.review === undefined || isPlainObject(changes.review))
  ) {
    const review = { ...changes.review };
    const before = current.review.provider ?? current.provider;
    const after =
      { ...current.review, ...review }.provider ??
      changes.provider ??
      current.provider;
    applyAccountPatch(current.review, review, before !== after);
    changes.review = review;
  }
  return mergePatch(current, changes, schema);
}

/** Keep an existing retry list in step with edits to a local default.
 * @param {Settings['providers']} current - Saved providers
 * @param {Record<string, unknown>} patch - Provider changes
 * @returns {unknown}
 * Provider settings with inherited retry commands synchronized.
 */
function mergeProviders(current, patch) {
  const changes = { ...patch };
  for (const id of LOCAL_PROVIDER_IDS) {
    const change = patch[id];
    const previous = current[id]?.preferredModels;
    if (
      previous?.length &&
      isPlainObject(change) &&
      Object.hasOwn(change, 'model') &&
      !Object.hasOwn(change, 'preferredModels')
    ) {
      const { model } = change;
      changes[id] = {
        ...change,
        preferredModels: model
          ? [model, ...previous.slice(1).filter(name => name !== model)]
          : [],
      };
    }
  }
  return mergePatch(current, changes, providersSchema);
}
