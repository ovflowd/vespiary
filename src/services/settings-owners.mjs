import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { parseRemote } from '#git/remote.mjs';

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
  'messaging.notifications',
  // Not where an approval may be given: an owner keeps kinds out of chats.
  'messaging.approvals.timeoutSec',
  'messaging.approvals.reactions',
  'messaging.attachments',
  'messaging.rateLimit',
  'messaging.web.enabled',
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
 * What of those a restore keeps as it is in use all the same: each starts
 * something, lets more of it run, or answers for a person.
 */
const SWITCHES = new Set([
  'messaging.approvals.timeoutSec',
  'messaging.approvals.reactions',
  'messaging.web.enabled',
  'orchestrator.enabled',
  'orchestrator.instances',
  'providers.*.enabled',
  'providers.*.maxConcurrentJobs',
  'swarm.maxConcurrentJobs',
  'swarm.maxAttempts',
  'swarm.review.autoExtend',
  'swarm.review.autoExtendRounds',
  'swarm.review.maxRounds',
  'swarm.review.maxTotalRounds',
  'swarm.review.softLimit',
  'swarm.spawn',
  'requests',
]);

const RESTORABLE = OPEN_SETTINGS.filter(path => !SWITCHES.has(path.join('.')));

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
  'providerOverrides.review.autoExtend',
  'providerOverrides.review.autoExtendRounds',
  'providerOverrides.review.maxTotalRounds',
  'providerOverrides.review.softLimit',
  'providerOverrides.review.reviewer',
  'providerOverrides.review.fix',
  ...PROVIDER_IDS.map(provider => `providerOverrides.${provider}`),
].map(path => path.split('.'));

/**
 * What who manages a project, and is no owner of the server, may set of it.
 * **Anything else is an owner's**, a new field too.
 */
const ADMIN_PROJECT = [
  'reviewInstall',
  'pushBranches',
  'sync',
  'providerOverrides.ci',
  'providerOverrides.issues',
  'providerOverrides.spawn',
  'providerOverrides.rules',
  'providerOverrides.review.maxRounds',
  'providerOverrides.review.autoExtend',
  'providerOverrides.review.autoExtendRounds',
  'providerOverrides.review.maxTotalRounds',
  'providerOverrides.review.softLimit',
  'providerOverrides.review.reviewer',
  'providerOverrides.review.fix',
].map(path => path.split('.'));

/**
 * What only who manages every project may set: labels decide which jobs run
 * where, and an account is the server's.
 */
const EVERY_PROJECT = [
  'labels',
  'providerOverrides.review.reviewer.accountId',
  'providerOverrides.review.reviewer.accountFailover',
  'providerOverrides.review.fix.accountId',
  'providerOverrides.review.fix.accountFailover',
].map(path => path.split('.'));

/** What a project may say of a provider of its own without an owner. */
const PROVIDER_KEYS = new Set(['model', 'effort']);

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
 * What of the settings someone who manages every project may set, for the
 * dashboard: what is under `open` and not under `owners`, dotted, `*` standing
 * for any name.
 *
 * @returns {{ open: string[], owners: string[] }} The paths
 */
export const managerSettings = () => ({
  open: OPEN_SETTINGS.map(path => path.join('.')),
  owners: OWNERS_SETTINGS.map(path => path.join('.')),
});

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
 * @param {string[][]} [open] - What is not for owners
 * @returns {string[][]} Their paths, the section first
 */
export const protectedSettings = (
  section,
  before,
  after,
  open = OPEN_SETTINGS
) => {
  const paths = changedPaths(before, after, [section]).filter(
    path => !isUnder(path, open)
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
 * The settings that a restore keeps as they are in use, where a backup has
 * others.
 *
 * @param {SettingsSection} section - The section
 * @param {unknown} before - Its value in use
 * @param {unknown} after - Its value in the backup
 * @returns {string[][]} Their paths, the section first
 */
export const keptByRestore = (section, before, after) =>
  protectedSettings(section, before, after, RESTORABLE);

/**
 * The settings for owners that decide who can sign in, or who somebody is: the
 * dashboard's address and passkeys, how long a sign-in lasts, what a chat bot
 * asks who wrote, and what a person signs in through to link a Git account.
 */
const SIGN_IN_SETTINGS = [
  'instance.publicUrl',
  'instance.gitLinkApps',
  'dashboard.origins',
  'dashboard.rpId',
  'dashboard.sessionTtlHours',
  'messaging.channels',
].map(path => path.split('.'));

/**
 * The part of a change of a section that decides it.
 *
 * @param {SettingsSection} section - The section
 * @param {unknown} before - Its value
 * @param {unknown} after - Its new value
 * @returns {string[][]} Their paths, the section first
 */
export const signInSettings = (section, before, after) =>
  protectedSettings(section, before, after).filter(path =>
    isUnder(path, SIGN_IN_SETTINGS)
  );

/**
 * What needs no passkey of an owner and is for owners of the server all the
 * same: joining machines, chat channels, and which orchestrators there are.
 */
const OWNERS_SETTINGS = [
  'cluster',
  'messaging.channels',
  'messaging.notifications',
  'orchestrator.instances',
].map(path => path.split('.'));

/**
 * The part of a change of a section that a caller who is no owner of the
 * server may not make.
 *
 * @param {SettingsSection} section - The section
 * @param {unknown} before - Its value
 * @param {unknown} after - Its new value
 * @returns {string[]} The settings, dotted
 */
export const ownerSettings = (section, before, after) => {
  const paths = [
    ...protectedSettings(section, before, after),
    ...changedPaths(before, after, [section]).filter(path =>
      isUnder(path, OWNERS_SETTINGS)
    ),
  ];

  return [...new Set(paths.map(path => path.join('.')))];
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

/**
 * @param {unknown} value - A project's override of one provider
 * @returns {boolean} Whether it names a model and an effort at most
 */
const isProviderChoice = value =>
  !isPlainObject(value) ||
  Object.keys(value).every(key => PROVIDER_KEYS.has(key));

/**
 * @param {string[]} path - A project field
 * @returns {boolean} Whether it is the override of one provider
 */
const isProviderOverride = ([name, provider = '', ...rest]) =>
  name === 'providerOverrides' &&
  rest.length === 0 &&
  /** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider);

/**
 * @param {string[]} path - A project field
 * @returns {boolean} Whether something under it needs every project
 */
const holdsMore = path =>
  EVERY_PROJECT.some(
    deeper =>
      deeper.length > path.length &&
      path.every((part, index) => part === deeper[index])
  );

/**
 * The part of a change of a project that is for owners of the server. Unlike
 * `changedPaths`, an empty object is not the same as a missing one: a project
 * that says nothing of a policy inherits it.
 *
 * @param {unknown} before - The old value
 * @param {unknown} after - The new one
 * @param {{ path: string[], everywhere: boolean }} at - Where they are, and
 * whether the caller manages every project
 * @returns {string[][]} The paths
 */
const ownersIn = (before, after, { path, everywhere }) => {
  if (isDeepStrictEqual(before ?? null, after ?? null)) {
    return [];
  }

  if (isUnder(path, EVERY_PROJECT)) {
    return everywhere ? [] : [path];
  }

  if (isProviderOverride(path)) {
    return isProviderChoice(after) ? [] : [path];
  }

  if (isUnder(path, ADMIN_PROJECT) && !holdsMore(path)) {
    return [];
  }

  const [old, next] = [before ?? {}, after ?? {}];

  if (!isPlainObject(old) || !isPlainObject(next)) {
    return [path];
  }

  const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])];

  return keys.length === 0
    ? [path]
    : keys.flatMap(key =>
        ownersIn(old[key], next[key], { path: [...path, key], everywhere })
      );
};

/**
 * The fields of a change of a project that a caller who is no owner of the
 * server may not set.
 *
 * @param {Record<string, unknown> | null} before - The project, or null for a
 * new one
 * @param {Record<string, unknown>} changes - The fields it would have
 * @param {boolean} everywhere - Whether the caller manages every project
 * @returns {string[]} The fields, dotted
 */
export const ownerProjectFields = (before, changes, everywhere) =>
  Object.entries(changes)
    .filter(([key, value]) => key !== 'expectedVersion' && value !== undefined)
    .flatMap(([key, value]) =>
      ownersIn(before?.[key], value, { path: [key], everywhere })
    )
    .map(path => path.join('.'));

/**
 * Whether a Git source is on a host of its own, named in full: not a folder or
 * an address of this server, where another project's work may be.
 *
 * @param {string} source - A Git source
 * @returns {boolean} True when it is
 */
const isHosted = source => {
  const host = parseRemote(source)?.host.replace(/\.?(?::\d+)?$/, '') ?? '';

  return (
    /\.[a-z][a-z0-9-]*$/.test(host) &&
    !/\.(?:local|localhost|localdomain[a-z0-9-]*)$/.test(host) &&
    host !== hostname().toLowerCase()
  );
};

/**
 * The fields of a new project that a caller who is no owner of the server may
 * not set: it may add a Git project on another host, which pushes, if at all,
 * with the account its host has.
 *
 * @param {Record<string, unknown>} fields - The project, as validated
 * @returns {string[]} The fields, dotted
 */
export const ownerNewProjectFields = fields => {
  const { name: _, sourceKind, source, autoPush, ...rest } = fields;

  return [
    ...(sourceKind === 'git' && isHosted(String(source)) ? [] : ['source']),
    ...(autoPush === undefined || autoPush === true ? [] : ['autoPush']),
    ...ownerProjectFields(null, rest, true),
  ];
};
