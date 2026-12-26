import { mergePatch } from '#config/merge-patch.mjs';
import { needsPerplexityOn, PERPLEXITY_ON } from '#config/perplexity.mjs';
import { sameJson } from '#core/same-json.mjs';

/** @import { ApiServices, ChannelInput, InitInput } from '../types.d.ts' */

/** A new channel's settings before the flags fill in the rest. */
const NEW_CHANNEL = Object.freeze({
  enabled: true,
  label: '',
  progress: true,
  commands: true,
  dm: true,
  options: {},
});

/**
 * The provider, swarm and instance patches the flags ask for.
 *
 * @param {InitInput} input - The init input
 * @returns {Record<string, Record<string, unknown>>} Section → merge patch
 */
const flagPatches = input => {
  /** @type {Record<string, Record<string, unknown>>} */
  const patches = {};

  if (input.orchestrator) {
    const { provider, model } = input.orchestrator;

    patches.orchestrator = { provider, model };
  }

  if (input.swarm || input.maxJobs !== undefined) {
    patches.swarm = {
      ...(input.swarm
        ? { provider: input.swarm.provider, model: input.swarm.model }
        : {}),
      ...(input.maxJobs === undefined
        ? {}
        : { maxConcurrentJobs: input.maxJobs }),
    };
  }

  if (input.name || input.publicUrl) {
    patches.instance = {
      ...(input.name ? { name: input.name } : {}),
      ...(input.publicUrl ? { publicUrl: input.publicUrl } : {}),
    };
  }

  return patches;
};

/**
 * The dashboard patch a public URL needs: its origin allowed, and the rpId
 * set when there is none yet.
 *
 * @param {ApiServices} services - The services
 * @param {string} publicUrl - The public dashboard URL
 * @returns {Promise<Record<string, unknown>>} The dashboard merge patch
 */
const dashboardPatch = async (services, publicUrl) => {
  const url = new URL(publicUrl);
  const dashboard = await services.settings.get('dashboard');

  return {
    origins: [...new Set([...dashboard.origins, url.origin])],
    ...(dashboard.rpId ? {} : { rpId: url.hostname }),
  };
};

/**
 * A channel as stored: the previous one (or defaults) with the flags' platform,
 * group and secrets.
 *
 * @param {ChannelInput} channel - The channel from the flags
 * @param {any} previous - The stored channel with the same id, or null
 * @returns {any} The channel settings
 */
const channelSettings = (channel, previous) => ({
  ...(previous ?? NEW_CHANNEL),
  id: channel.id,
  platform: channel.platform,
  group: channel.group ?? previous?.group ?? null,
  secrets: { ...previous?.secrets, ...channel.secrets },
});

/**
 * Adds the flags' channels whose id is new (or replaces them with `force`),
 * so other channels and stored secret refs survive. Channels a newer version
 * saved are kept whole, even with `force`: init runs at every start of a
 * container or VM, which must come up after going back a version.
 *
 * @param {ApiServices} services - The services
 * @param {InitInput} input - The init input
 * @returns {Promise<{ patch: Record<string, unknown> | null, kept: string[] }>}
 * The messaging patch, if anything changed, and the channels left as they were
 */
const channelsPatch = async (services, input) => {
  const { value: messaging, unreadable } =
    await services.settings.entry('messaging');

  if (unreadable) {
    return {
      patch: null,
      kept: ['messaging (saved by a newer Vespiary: update this node first)'],
    };
  }

  const channels = structuredClone(messaging.channels);
  /** @type {string[]} */
  const kept = [];

  for (const channel of input.channels) {
    const index = channels.findIndex(
      (/** @type {any} */ existing) => existing.id === channel.id
    );

    if (index === -1) {
      channels.push(channelSettings(channel, null));
    } else if (input.force) {
      channels[index] = channelSettings(channel, channels[index]);
    } else if (channel.group && channel.group !== channels[index]?.group) {
      kept.push(`messaging channel ${channel.id}`);
    }
  }

  const changed = !sameJson(channels, messaging.channels);

  return { patch: changed ? { channels } : null, kept };
};

/**
 * Settings the flags ask for, as merge patches per section. A section someone
 * already configured is kept unless `force`, like seeds: init runs again on
 * every container or VM start, and must not undo later changes. Channels are
 * added when their id is new (or replaced with `force`).
 *
 * @param {ApiServices} services - The services
 * @param {InitInput} input - The init input
 * @param {Set<string>} fresh - Sections nobody had written before this run
 * @returns {Promise<{ changed: string[], kept: string[] }>} The sections
 * changed, and what was left as it was
 */
export const applySettingFlags = async (services, input, fresh) => {
  const patches = flagPatches(input);
  /** @type {string[]} */
  const kept = [];

  if (input.publicUrl) {
    patches.dashboard = await dashboardPatch(services, input.publicUrl);
  }

  if (input.channels.length > 0) {
    const channels = await channelsPatch(services, input);

    kept.push(...channels.kept);

    if (channels.patch) {
      patches.messaging = channels.patch;
    }
  }

  /** @type {Record<string, unknown>} */
  const pending = {};

  for (const [section, patch] of Object.entries(patches)) {
    const before = await services.settings.get(/** @type {any} */ (section));
    const after = mergePatch(before, patch);

    if (sameJson(after, before)) {
      continue;
    }

    if (section !== 'messaging' && !fresh.has(section) && !input.force) {
      kept.push(section);
      continue;
    }

    pending[section] = patch;
  }

  const roles = /** @type {const} */ (['orchestrator', 'swarm']);
  if (
    roles.some(role => pending[role] && input[role]?.provider === 'perplexity')
  ) {
    const written = await services.settings.isWritten('providers');
    const optIn = await needsPerplexityOn(
      services.settings,
      fresh.has('providers') && !written
    );
    if (optIn) {
      pending.providers = PERPLEXITY_ON;
    }
  }
  const changed = Object.keys(pending);
  if (changed.length) {
    await services.settings.updateMany(pending, { by: 'init' });
  }
  return { changed, kept };
};
