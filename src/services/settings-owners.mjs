import { isDeepStrictEqual } from 'node:util';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { isPlainObject } from '#config/plain-object.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */

/**
 * The settings that neither run a command, nor decide who somebody is, nor
 * weaken a protection or erase the trail, as path prefixes; `*` stands for
 * one name. **Every other setting is for owners** and needs a fresh passkey,
 * so a new one is safe before anybody thinks about it.
 */
const OPEN_SETTINGS = [
  'instance.name',
  'instance.timezone',
  'instance.issueBase',
  'messaging.progress',
  'messaging.approvals',
  'messaging.attachments',
  'messaging.rateLimit',
  'messaging.web',
  'orchestrator.provider',
  'orchestrator.fallbacks',
  'orchestrator.effort',
  'orchestrator.model',
  'orchestrator.account',
  'orchestrator.accountFailover',
  'orchestrator.mode',
  'orchestrator.enabled',
  'orchestrator.statusLine',
  'orchestrator.console',
  'orchestrator.guard',
  'orchestrator.instances',
  'orchestrator.routing',
  'swarm.memory',
  'swarm.spawn',
  'swarm.memoryTokens',
  'swarm.memoryEmbeddingModel',
  'swarm.memorySuggestionModels',
  'swarm.provider',
  'swarm.account',
  'swarm.accountFailover',
  'swarm.effort',
  'swarm.model',
  'swarm.nodeModels',
  'swarm.fallbacks',
  'swarm.fallbackEfforts',
  'swarm.maxConcurrentJobs',
  'swarm.maxAttempts',
  'swarm.jobTimeoutMin',
  'swarm.review.provider',
  'swarm.review.account',
  'swarm.review.accountFailover',
  'swarm.review.maxRounds',
  'swarm.review.autoExtend',
  'swarm.review.autoExtendRounds',
  'swarm.review.maxTotalRounds',
  'swarm.review.softLimit',
  'providers.*.enabled',
  'providers.*.preferredModels',
  'providers.*.model',
  'providers.*.maxConcurrentJobs',
  'requests',
  'cluster',
  // Stricter is free. The write itself asks for what loosens it
  // (`assertRuleChange`), which a token cannot give.
  'landing',
].map(path => path.split('.'));

/**
 * The fields of a project that are not for owners, as `OPEN_SETTINGS`. A
 * project's folder on the server and its default branch are checked apart.
 * Its setup command runs right before its checks, so it can switch one off.
 */
const OPEN_PROJECT = [
  'reviewInstall',
  'pushBranches',
  'autoPush',
  'labels',
  'sync',
  'providerOverrides.ci',
  'providerOverrides.issues',
  'providerOverrides.spawn',
  'providerOverrides.rules',
  'providerOverrides.review.maxRounds',
  'providerOverrides.review.softLimit',
  'providerOverrides.review.reviewer',
  'providerOverrides.review.fix',
  ...PROVIDER_IDS.map(provider => `providerOverrides.${provider}`),
].map(path => path.split('.'));

/** Options of a chat channel that name no server and do nothing else. */
const OPEN_CHANNEL_OPTIONS = new Set(['issueBase', 'phone']);

/**
 * The paths that differ between two values. Two objects are compared by key,
 * anything else as a whole; a missing value or null equals an empty object,
 * but an object that takes another value's place differs as a whole.
 *
 * @param {unknown} before - The old value
 * @param {unknown} after - The new one
 * @param {string[]} [path] - Where they are
 * @returns {string[][]} The paths
 */
const changedPaths = (before, after, path = []) => {
  const [old = {}, next = {}] = [before ?? undefined, after ?? undefined];

  if (!isPlainObject(old) || !isPlainObject(next)) {
    return isDeepStrictEqual(before ?? null, after ?? null) ? [] : [path];
  }

  const keys = new Set([...Object.keys(old), ...Object.keys(next)]);

  return [...keys].flatMap(key =>
    changedPaths(old[key], next[key], [...path, key])
  );
};

/**
 * Whether a path lies under one of some prefixes.
 *
 * @param {string[]} path - The path
 * @param {string[][]} prefixes - The prefixes
 * @returns {boolean} True when it does
 */
const isUnder = (path, prefixes) =>
  prefixes.some(
    prefix =>
      prefix.length <= path.length &&
      prefix.every((name, index) => name === '*' || name === path[index])
  );

/**
 * The options of a chat channel for owners that a change sets: the address of
 * the server it talks to, and any option nobody has looked at.
 *
 * @param {{ options?: Record<string, unknown> } | undefined} before - The
 * channel as it is, if it exists
 * @param {{ options?: Record<string, unknown> }} after - The new channel
 * @returns {string[]} The options
 */
export const protectedChannelOptions = (before, after) =>
  changedPaths(before?.options, after.options)
    .map(([name = '']) => name)
    .filter(name => !OPEN_CHANNEL_OPTIONS.has(name));

/**
 * The settings for owners that a change of a section touches.
 *
 * @param {SettingsSection} section - The section
 * @param {unknown} before - Its value
 * @param {unknown} after - Its new value
 * @returns {string[][]} Their paths, the section first
 */
export const protectedSettings = (section, before, after) => {
  const paths = changedPaths(before, after, [section]).filter(
    path => !isUnder(path, OPEN_SETTINGS)
  );

  if (section !== 'messaging') {
    return paths;
  }

  const [old, next] = [before, after].map(
    value => /** @type {any} */ (value)?.channels ?? []
  );
  if (!Array.isArray(old) || !Array.isArray(next)) {
    return paths;
  }

  const channels = next.flatMap((/** @type {any} */ channel) => {
    const known = old.find(
      (/** @type {any} */ item) => item?.id === channel.id
    );

    return protectedChannelOptions(known, channel).map(option => [
      section,
      'channels',
      channel.id,
      option,
    ]);
  });

  return [...paths.filter(path => path[1] !== 'channels'), ...channels];
};

/**
 * The fields for owners that a change of a project touches.
 *
 * @param {Record<string, unknown> | null} before - The project, or null for a
 * new one
 * @param {Record<string, unknown>} after - The fields it would have
 * @returns {string[][]} Their paths
 */
export const protectedProjectFields = (before, after) =>
  Object.entries(after)
    .filter(([, value]) => value !== undefined)
    .flatMap(([key, value]) => changedPaths(before?.[key], value, [key]))
    .filter(path => {
      const [name = ''] = path;

      // A Git project can name a repository of this server too.
      if (name === 'source') {
        return (
          (before ?? after).sourceKind === 'path' ||
          String(after.source).startsWith('file:')
        );
      }

      if (name === 'defaultBranch') {
        return before !== null;
      }

      return !(
        ['name', 'sourceKind', 'remote', 'expectedVersion'].includes(name) ||
        isUnder(path, OPEN_PROJECT)
      );
    });
