import { resolve } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { parseAgentList } from '#providers/install-plan.mjs';

import { POSTGRES_URL } from '../constants.mjs';
import { readSecret } from '../input.mjs';
import {
  checkLocalDatabase,
  localStoreUrl,
  setupCommand,
} from '../local-postgres.mjs';
import {
  parseAccountArg,
  parseGroupArgs,
  parsePersonArg,
  parseProjectArg,
} from './arguments.mjs';
import { readInitFile } from './config-file.mjs';

/** @import { ChannelInput, CommandContext, InitInput } from '../types.d.ts' */

/**
 * The store the `--store` flag names.
 *
 * @param {string | undefined} store - `sqlite`, `postgres` for the one of this
 * machine, a postgres URL, or nothing
 * @returns {InitInput['store']} The store, or undefined without the flag
 */
const storeFromFlag = store => {
  if (!store) {
    return undefined;
  }

  if (store === 'sqlite') {
    return { driver: 'sqlite', url: null };
  }

  if (store === 'postgres') {
    return { driver: 'postgres', url: localStoreUrl() };
  }

  if (!POSTGRES_URL.test(store)) {
    throw invalid(
      '--store takes sqlite, postgres or a postgres:// URL (env:NAME / file:/path also work)'
    );
  }

  return { driver: 'postgres', url: store };
};

/**
 * Refuses `--store postgres` where this machine's database is not ready, before
 * init writes anything.
 *
 * @param {string | undefined} store - The `--store` value
 * @returns {Promise<void>}
 */
const assertLocalDatabase = async store => {
  if (store !== 'postgres') {
    return;
  }

  const { problem } = await checkLocalDatabase(localStoreUrl());

  if (problem) {
    const { command, lists } = await setupCommand();
    const how = lists ? 'run as root the steps this lists' : 'set it up with';

    throw invalid(
      `--store postgres: ${problem}. On Debian, Ubuntu and Arch, ${how}: ${command}`
    );
  }
};

/**
 * The node and instance settings the flags give, without the ones left out.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @param {string} cwd - The working directory
 * @returns {Partial<InitInput>} The given settings
 */
const settingsFromFlags = (opts, cwd) => {
  const given = {
    home: opts.home ? resolve(cwd, opts.home) : undefined,
    listen: opts.listen,
    store: storeFromFlag(opts.store),
    cluster: opts.cluster,
    nodeName: opts.nodeName,
    labels: opts.labels,
    capacity: opts.capacity,
    capabilities: opts.capabilities,
    orchestrator: opts.orchestrator,
    swarm: opts.swarm,
    maxJobs: opts.maxJobs,
    name: opts.name,
  };

  return {
    ...Object.fromEntries(
      Object.entries(given).filter(
        ([, value]) => value !== undefined && value !== ''
      )
    ),
    // An empty --public-url is an answer (localhost only), not a missing one.
    ...(opts.publicUrl === undefined ? {} : { publicUrl: opts.publicUrl }),
  };
};

/**
 * The agent CLIs to install, keeping "not given" (undefined, init asks) apart
 * from an explicit `none` or empty list (install nothing, ask nothing).
 *
 * @param {string[] | undefined} names - `--install-agents` or the init
 * file's list
 * @returns {InitInput['installAgents']} The agents, or undefined when not
 * given
 */
const agentsFromFlags = names =>
  names && parseAgentList(names.filter(name => name !== 'none'));

/**
 * The primary to join, reading the node token the safe way.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<InitInput['join']>} The join request, or undefined without
 * `--join`
 */
const joinFromFlags = async ({ opts, io, out }) => {
  if (opts.code !== undefined && opts.token !== undefined) {
    throw invalid('Choose --token or --code');
  }
  const secret = opts.token ?? opts.code;
  if (!opts.join) {
    if (secret !== undefined) {
      throw invalid('--token is only used with --join');
    }

    return undefined;
  }

  if (secret === undefined) {
    throw invalid('--join needs --token <node token> (-, @file or env:NAME)');
  }

  const token = await readSecret({
    io,
    out,
    flag: '--token',
    value: secret,
    label: 'node token from the primary',
  });

  return { url: opts.join, token, insecure: Boolean(opts.insecure) };
};

/**
 * The accounts the `--account` flags give, reading their secrets.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<Record<string, unknown>[]>} Account seed entries
 */
const accountsFromFlags = async ({ opts, io, out }) => {
  const accounts = [];

  for (const spec of (opts.account ?? []).map(parseAccountArg)) {
    let secret;

    if (spec.kind !== 'cli_login') {
      secret = await readSecret({
        io,
        out,
        flag: `--account ${spec.provider}`,
        value: String(spec.source),
      });
    }

    accounts.push({
      provider: spec.provider,
      label: 'default',
      authKind: spec.kind,
      ...(secret ? { secret } : {}),
    });
  }

  return accounts;
};

/**
 * The bot tokens the channel flags give, per platform, in the order the
 * secrets are read.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<[ChannelInput['platform'], Record<string, string>][]>}
 * Platform and secrets of each channel
 */
const channelSecrets = async ({ opts, io, out }) => {
  /** @type {[ChannelInput['platform'], Record<string, string>][]} */
  const channels = opts.whatsapp ? [['whatsapp', {}]] : [];

  for (const [platform, flag, value] of /** @type {const} */ ([
    ['telegram', '--telegram-token', opts.telegramToken],
    ['discord', '--discord-token', opts.discordToken],
  ])) {
    if (value !== undefined) {
      const botToken = await readSecret({ io, out, flag, value });

      channels.push([platform, { botToken }]);
    }
  }

  if (opts.slackBotToken === undefined && opts.slackAppToken === undefined) {
    return channels;
  }

  if (opts.slackBotToken === undefined || opts.slackAppToken === undefined) {
    throw invalid(
      'Slack needs both --slack-bot-token and --slack-app-token (Socket Mode)'
    );
  }

  const botToken = await readSecret({
    io,
    out,
    flag: '--slack-bot-token',
    value: opts.slackBotToken,
  });
  const appToken = await readSecret({
    io,
    out,
    flag: '--slack-app-token',
    value: opts.slackAppToken,
  });

  channels.push(['slack', { botToken, appToken }]);

  return channels;
};

/**
 * The chat channels the flags add, each with its group.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<ChannelInput[]>} The channels
 */
const channelsFromFlags = async ctx => {
  const groups = parseGroupArgs(ctx.opts.group ?? []);
  const channels = await channelSecrets(ctx);

  return channels.map(([platform, secrets]) => ({
    id: platform,
    platform,
    secrets,
    group: groups[platform] ?? groups['*'] ?? null,
  }));
};

/**
 * Builds the init input from flags (reading secrets the safe way), without
 * prompting.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<InitInput>} The init input
 */
export const inputFromFlags = async ctx => {
  const { opts, io } = ctx;
  let file = null;

  if (opts.config) {
    file = await readInitFile(resolve(io.cwd, opts.config));
  }

  const projects = (opts.project ?? []).map((/** @type {string} */ value) =>
    parseProjectArg(value, io.cwd)
  );
  const people = (opts.person ?? []).map(parsePersonArg);
  const installAgents = agentsFromFlags(
    opts.installAgents ?? file?.init.installAgents
  );
  const settings = settingsFromFlags(opts, io.cwd);
  await assertLocalDatabase(opts.store);
  const join = await joinFromFlags(ctx);

  if (opts.owner) {
    people.push({ name: opts.owner, roles: ['owner'] });
  }

  const accounts = await accountsFromFlags(ctx);
  const channels = await channelsFromFlags(ctx);

  return {
    file,
    projects,
    people,
    accounts,
    channels,
    installAgents,
    agentMethod: opts.agentMethod,
    service: opts.service ?? file?.init.service,
    force: Boolean(opts.force),
    ...(join && ['darwin', 'win32'].includes(process.platform)
      ? { capabilities: ['files'] }
      : {}),
    ...settings,
    ...(join ? { join, cluster: 'satellite' } : {}),
  };
};
