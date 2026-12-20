import { invalid } from '#core/errors.mjs';

import {
  orchestratorSchema,
  providersSchema,
  swarmSchema,
} from './sections/agents.mjs';
import { clusterSchema } from './sections/cluster.mjs';
import { gitPolicySchema } from './sections/git-policy.mjs';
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
