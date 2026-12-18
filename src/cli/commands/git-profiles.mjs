import { invalid } from '#core/errors.mjs';
import { findByIdOrName } from '#core/ids.mjs';

import { choice, collect, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { checkCell, reportCheck } from './git-accounts.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * Where a profile is the default: everywhere, its hosts, or nowhere.
 *
 * @param {any} row - The profile
 * @returns {string} The cell
 */
const defaultCell = row => (row.isDefault ? 'yes' : row.hosts.join(','));

/** @type {Column[]} */
export const PROFILE_COLUMNS = [
  { key: 'id' },
  { key: 'name', max: 30 },
  { key: 'email', from: 'userEmail', max: 40 },
  { key: 'signing' },
  { key: 'githubUser', label: 'github user', max: 39 },
  { key: 'default', get: defaultCell },
  { key: 'check', get: checkCell },
];

/**
 * The key of a new profile: imported from a flag, else generated.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [signing] - Effective signing mode
 * @returns {Promise<Record<string, unknown>>} `generate` or `privateKey`
 */
const profileKey = async (ctx, signing = ctx.opts.signing) => {
  if (
    ctx.opts.key &&
    (ctx.opts.generate ||
      ctx.opts.publicKey !== undefined ||
      ctx.opts.signerSocket !== undefined ||
      (signing !== 'ssh' && signing !== 'gpg'))
  ) {
    throw invalid(
      '--key requires ssh or gpg signing and cannot be combined with other key options'
    );
  }
  const { opts } = ctx;
  if (!opts.key && opts.signing !== 'ssh' && opts.signing !== 'gpg') {
    return {};
  }

  if (!opts.key) {
    return { generate: true };
  }

  const privateKey = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--key',
    value: opts.key,
  });

  return { privateKey: `${privateKey}\n` };
};

/**
 * Adds a profile and prints the public key to register.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The profile's name
 * @returns {Promise<void>}
 */
const addProfile = async (ctx, name) => {
  const { opts } = ctx;
  const key = await profileKey(ctx);
  const client = await ctx.client();
  const profile = await client.post('/git/profiles', {
    name,
    userName: opts.userName,
    userEmail: opts.email,
    signing: opts.signing,
    ...key,
    ...(opts.publicKey ? { publicKey: opts.publicKey } : {}),
    ...(opts.signerSocket ? { signerSocket: opts.signerSocket } : {}),
    ...(opts.account ? { accountId: opts.account } : {}),
    ...(opts.githubUser ? { githubUser: opts.githubUser } : {}),
    ...(opts.host ? { hosts: opts.host } : {}),
    isDefault: Boolean(opts.default),
  });
  ctx.out.result(profile, data => {
    ctx.out.success(`added ${data.name} (${data.id})`);
    if (data.publicKey) {
      const what = data.signing === 'gpg' ? 'GPG key' : 'SSH signing key';
      ctx.out.line(`Register this ${what} on the account, then run`);
      ctx.out.line(`vespiary git profiles check ${data.name}:`);
      ctx.out.line(data.publicKey);
    }
  });
};

/**
 * Registers `git profiles add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} profiles - The `git profiles` command
 * @returns {void}
 */
const registerAdd = (io, profiles) => {
  const add = profiles
    .command('add')
    .argument('<name>', 'a name for the profile')
    .requiredOption('--user-name <name>', 'git user.name')
    .requiredOption(
      '--email <email>',
      'git user.email: a verified email of the account that holds the key'
    )
    .option(
      '--signing <kind>',
      'none, signer, ssh or gpg',
      choice(['none', 'signer', 'ssh', 'gpg'], 'signing'),
      'none'
    )
    .option(
      '--key <value>',
      'import a private key without passphrase: -, @file or env:NAME (default: generate one)'
    )
    .option(
      '--public-key <key>',
      "signer: the signer's public key (default: executor.signing.publicKey)"
    )
    .option('--signer-socket <path>', "signer: the signer's socket")
    .option('--account <account>', 'the account whose host lists the key')
    .option(
      '--github-user <login>',
      'the GitHub user who holds the key, to check it without such an account'
    )
    .option('--host <host>', 'the default for this host (repeatable)', collect)
    .option('--default', 'the default profile everywhere else')
    .description(
      'add a profile; ssh and gpg keys are generated (or imported) and kept encrypted'
    );
  bind(io, clientOptions(add), addProfile);
};

/**
 * Resolves a profile and its current version before acting on it.
 *
 * @param {Awaited<ReturnType<CommandContext['client']>>} client - API client
 * @param {string} id - Profile name or id
 * @returns {Promise<any>} Public profile
 */
const findProfile = async (client, id) => {
  const body = await client.get('/git/profiles');
  const profile = findByIdOrName(body.profiles, id, 'git profile');
  if (!profile) {
    throw invalid(`git profile ${id} not found`);
  }

  return profile;
};

/**
 * Resolves the optional profile for a project mapping or import.
 *
 * @param {Awaited<ReturnType<CommandContext['client']>>} client - API client
 * @param {string} [ref] - Profile name or id
 * @returns {Promise<string | null>} The selected id
 */
export const profileOption = async (client, ref) => {
  if (ref === undefined) {
    return null;
  }
  const profile = await findProfile(client, ref);

  return profile.id;
};

/**
 * Sends only explicitly requested profile changes.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - Profile name or id
 * @returns {Promise<void>}
 */
const setProfile = async (ctx, id) => {
  const { opts } = ctx;
  const client = await ctx.client();
  const current = await findProfile(client, id);
  let key = {};
  if (opts.key) {
    key = await profileKey(ctx, opts.signing ?? current.signing);
  }
  const profile = await client.patch(`/git/profiles/${enc(current.id)}`, {
    expectedUpdatedAt: current.updatedAt,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.userName ? { userName: opts.userName } : {}),
    ...(opts.email ? { userEmail: opts.email } : {}),
    ...key,
    signing: opts.signing,
    generate: opts.generate,
    publicKey: opts.publicKey === false ? null : opts.publicKey,
    signerSocket: opts.signerSocket,
    accountId: opts.account === false ? null : opts.account,
    ...(opts.githubUser === undefined
      ? {}
      : { githubUser: opts.githubUser || null }),
    hosts: opts.host === false ? [] : opts.host,
    isDefault: opts.default,
  });
  ctx.out.result(profile, data => ctx.out.success(`updated ${data.name}`));
};

/**
 * Registers `git profiles set` and `key`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} profiles - The `git profiles` command
 * @returns {void}
 */
const registerChanges = (io, profiles) => {
  const set = profiles
    .command('set')
    .argument('<profile>', 'id or name')
    .option('--name <name>', 'rename it')
    .option('--user-name <name>', 'git user.name')
    .option('--email <email>', 'git user.email')
    .option(
      '--signing <kind>',
      'none, signer, ssh or gpg',
      choice(['none', 'signer', 'ssh', 'gpg'], 'signing')
    )
    .option(
      '--key <value>',
      'replace the private key from -, @file or env:NAME'
    )
    .option('--generate', 'replace the held key with a generated key')
    .option('--public-key <key>', "signer: the signer's public key")
    .option('--no-public-key', "use the node's signer public key")
    .option('--signer-socket <path>', "signer: the signer's socket")
    .option('--account <account>', 'the account to check the key with')
    .option('--no-account', 'use the default account')
    .option(
      '--github-user <login>',
      'the GitHub user who holds the key, to check it without such an account'
    )
    .option('--no-github-user', 'forget the GitHub user')
    .option(
      '--host <host>',
      'the hosts it is the default for (replaces)',
      collect
    )
    .option('--no-host', 'clear host defaults')
    .option('--default', 'make it the default')
    .option('--no-default', 'remove the global default')
    .description(
      'change a profile, keeping its key unless replaced or signing changes'
    );
  bind(io, clientOptions(set), setProfile);

  const key = profiles
    .command('key')
    .argument('<profile>', 'id or name')
    .description('print the public key to register on the host');
  bind(io, clientOptions(key), async (ctx, id) => {
    const client = await ctx.client();
    const profile = await findProfile(client, id);
    ctx.out.result(
      { publicKey: profile.publicKey, keyId: profile.keyId },
      data =>
        ctx.out.line(data.publicKey ?? '(no key: the profile does not sign)')
    );
  });

  registerRemoval(io, profiles);
};

/**
 * Registers `git profiles rm` and `check`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} profiles - The `git profiles` command
 * @returns {void}
 */
const registerRemoval = (io, profiles) => {
  const rm = profiles
    .command('rm')
    .alias('remove')
    .argument('<profile>', 'id or name')
    .description('remove a profile and its key');
  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    const client = await ctx.client();
    const profile = await findProfile(client, id);
    await ctx.confirm(
      `Remove git profile ${profile.name} (${profile.id}) and its key?`
    );
    await client.delete(`/git/profiles/${enc(profile.id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });

  const check = profiles
    .command('check')
    .argument('<profile>', 'id or name')
    .description(
      "check the profile's key is registered on its account, so commits show as verified"
    );
  bind(io, clientOptions(check), async (ctx, id) => {
    const client = await ctx.client();
    const profile = await findProfile(client, id);
    const result = await client.post(
      `/git/profiles/${enc(profile.id)}/check`,
      {}
    );
    reportCheck(ctx, result);
  });
};

/**
 * Registers `vespiary git profiles`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} git - The `git` command
 * @returns {void}
 */
export const registerGitProfileCommands = (io, git) => {
  const profiles = git
    .command('profiles')
    .description('who commits, and how commits are signed');
  const ls = profiles.command('ls').alias('list').description('list profiles');
  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/git/profiles');
    ctx.out.result(body, data =>
      ctx.out.table(data.profiles, PROFILE_COLUMNS, {
        empty: 'no git profiles',
      })
    );
  });

  registerAdd(io, profiles);
  registerChanges(io, profiles);
};
