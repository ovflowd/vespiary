import { invalid } from '#core/errors.mjs';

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
 * @returns {Promise<Record<string, unknown>>} `generate` or `privateKey`
 */
const profileKey = async ctx => {
  const { opts } = ctx;
  if (opts.signing !== 'ssh' && opts.signing !== 'gpg') {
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
    .option('--account <account>', 'the account to check the key with')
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
    .option('--default', 'make it the default')
    .description(
      'change a profile (its key stays: add a profile for a new key)'
    );
  bind(io, clientOptions(set), async (ctx, id) => {
    const { opts } = ctx;
    const client = await ctx.client();
    const profile = await client.patch(`/git/profiles/${enc(id)}`, {
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.userName ? { userName: opts.userName } : {}),
      ...(opts.email ? { userEmail: opts.email } : {}),
      ...(opts.account ? { accountId: opts.account } : {}),
      ...(opts.githubUser === undefined
        ? {}
        : { githubUser: opts.githubUser || null }),
      ...(opts.host ? { hosts: opts.host } : {}),
      ...(opts.default ? { isDefault: true } : {}),
    });
    ctx.out.result(profile, data => ctx.out.success(`updated ${data.name}`));
  });

  const key = profiles
    .command('key')
    .argument('<profile>', 'id or name')
    .description('print the public key to register on the host');
  bind(io, clientOptions(key), async (ctx, id) => {
    const client = await ctx.client();
    const body = await client.get('/git/profiles');
    const profile = body.profiles.find(
      (/** @type {any} */ item) => item.id === id || item.name === id
    );
    if (!profile) {
      throw invalid(`git profile ${id} not found`);
    }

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
    await ctx.confirm(`Remove git profile ${id} and its key?`);
    const client = await ctx.client();
    await client.delete(`/git/profiles/${enc(id)}`);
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
    const result = await client.post(`/git/profiles/${enc(id)}/check`, {});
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
