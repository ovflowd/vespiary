import { invalid } from '#core/errors.mjs';

import { choice, enc, examples, intArg, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { CliExit } from '../prompts.mjs';
import { askTerms } from '../terms.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const KINDS = ['sftp', 'scp', 'smb'];
const PROTECTIONS = ['encrypt', 'sign'];

/**
 * Where a remote's projects live: its share and root.
 *
 * @param {any} row - The remote
 * @returns {string} The cell
 */
const rootCell = row => (row.share ? `${row.share}:${row.root}` : row.root);

/**
 * A remote's pinned host key, or a Samba share's protection.
 *
 * @param {any} row - The remote
 * @returns {string} The cell
 */
const pinCell = row =>
  row.kind === 'smb'
    ? row.protection
    : (row.hostKey?.fingerprint ?? 'not pinned');

/**
 * The projects that use a remote.
 *
 * @param {any} row - The remote
 * @returns {string} The cell
 */
const usersCell = row => (row.usedBy ?? []).join(', ');

/** @type {Column[]} */
const REMOTE_COLUMNS = [
  { key: 'name' },
  { key: 'kind' },
  { key: 'host' },
  { key: 'user' },
  { key: 'root', get: rootCell },
  { key: 'pin', get: pinCell, max: 24 },
  { key: 'projects', get: usersCell },
];

/** @type {Column[]} */
const ENTRY_COLUMNS = [
  { key: 'type' },
  { key: 'size', align: 'right' },
  { key: 'name' },
];

/**
 * The private key or password given to `add` or `update`, read from stdin,
 * a file or the environment, never from argv by preference.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<{ privateKey?: string, password?: string }>} The
 * credential, or nothing when neither flag was given
 */
const credentialOf = async ctx => {
  const { opts } = ctx;

  if (opts.key && opts.password) {
    throw invalid('give --key or --password, not both');
  }

  if (opts.key) {
    const privateKey = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--key',
      value: opts.key,
      label: 'Private key',
    });

    return { privateKey };
  }

  if (opts.password) {
    const password = await readSecret({
      io: ctx.io,
      out: ctx.out,
      flag: '--password',
      value: opts.password,
      label: 'Password',
    });

    return { password };
  }

  return {};
};

/**
 * The connection fields `add` and `update` share, from the options given.
 *
 * @param {Record<string, any>} opts - The parsed options
 * @returns {Record<string, unknown>} The fields
 */
const connectionFields = opts => ({
  ...(opts.host ? { host: opts.host } : {}),
  ...(opts.port === undefined ? {} : { port: opts.port }),
  ...(opts.user ? { user: opts.user } : {}),
  ...(opts.root ? { root: opts.root } : {}),
  ...(opts.share ? { share: opts.share } : {}),
  ...(opts.domain === undefined ? {} : { domain: opts.domain || null }),
  ...(opts.protection ? { protection: opts.protection } : {}),
  ...(opts.label ? { labels: opts.label } : {}),
});

/**
 * Prints the keys a server offers, for an admin to compare.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ type: string, fingerprint: string }[]} keys - The keys
 * @returns {void}
 */
const printKeys = (ctx, keys) => {
  for (const key of keys) {
    ctx.out.line(`  ${key.type.padEnd(22)} ${key.fingerprint}`);
  }
};

/**
 * Adds a file remote; an SSH one is then pinned with `sources pin`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The remote's name
 * @returns {Promise<void>}
 */
const addRemote = async (ctx, name) => {
  const credential = await credentialOf(ctx);
  const client = await ctx.client();
  const receipt = await askTerms(ctx, ctx.opts.kind);
  const remote = await client.post('/sources/remotes', {
    ...receipt,
    name,
    kind: ctx.opts.kind,
    ...connectionFields(ctx.opts),
    ...credential,
  });

  ctx.out.result(remote, () => {
    ctx.out.success(`added ${remote.kind} remote ${remote.name}`);

    if (remote.kind !== 'smb') {
      ctx.out.info(
        `pin its host key before use: vespiary projects sources pin ${remote.name}`
      );
    }
  });
};

/**
 * Changes a file remote's fields or replaces its credential.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The remote
 * @returns {Promise<void>}
 */
const updateRemote = async (ctx, name) => {
  const credential = await credentialOf(ctx);
  const body = { ...connectionFields(ctx.opts), ...credential };

  if (Object.keys(body).length === 0) {
    throw invalid('nothing to change: give at least one option');
  }

  const client = await ctx.client();
  const remote = await client.patch(`/sources/remotes/${enc(name)}`, body);

  ctx.out.result(remote, () => {
    ctx.out.success(`${remote.name} updated`);

    if (remote.kind !== 'smb' && !remote.hostKey) {
      ctx.out.warn(
        `its host changed, so the old pin was dropped: vespiary projects sources pin ${remote.name}`
      );
    }
  });
};

/**
 * Pins a server's host key: the fingerprint given, or once confirmed the
 * server's ed25519 key (its first key when it has none).
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The remote
 * @returns {Promise<void>}
 */
const pinRemote = async (ctx, name) => {
  const client = await ctx.client();
  let fingerprint = ctx.opts.fingerprint;

  if (!fingerprint) {
    const scan = await client.post(`/sources/remotes/${enc(name)}/scan`, {});
    // ed25519 first: its fingerprint is the one admins most often have.
    const first =
      scan.keys.find(
        (/** @type {{ type: string }} */ key) => key.type === 'ssh-ed25519'
      ) ?? scan.keys[0];

    if (!ctx.out.json) {
      ctx.out.line(`${name} offers:`);
      printKeys(ctx, scan.keys);

      if (scan.pinned) {
        ctx.out.warn(`now pinned: ${scan.pinned.fingerprint}`);
      }
    }

    await ctx.confirm(
      `Pin ${first.type} ${first.fingerprint}? Compare it with the server's own (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub); to pin another key, pass --fingerprint.`
    );
    fingerprint = first.fingerprint;
  }

  const remote = await client.post(`/sources/remotes/${enc(name)}/pin`, {
    fingerprint,
  });

  ctx.out.result(remote, () =>
    ctx.out.success(`pinned ${remote.hostKey.fingerprint} for ${remote.name}`)
  );
};

/**
 * Lists a remote's root with its stored credential; exits 1 when that fails.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The remote
 * @returns {Promise<void>}
 */
const testRemote = async (ctx, name) => {
  const client = await ctx.client();
  const outcome = await client.post(`/sources/remotes/${enc(name)}/test`, {});

  ctx.out.result(outcome, () => {
    if (outcome.ok) {
      ctx.out.success(`${name} works (${outcome.entries} entries in its root)`);
    } else {
      ctx.out.error(`${name} failed: ${outcome.error}`);
    }
  });

  if (!outcome.ok) {
    throw new CliExit(1);
  }
};

/**
 * Registers `projects sources ls`, `show`, `test`, `browse` and `rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} sources - The `projects sources` command
 * @returns {void}
 */
const registerReads = (io, sources) => {
  const ls = sources
    .command('ls')
    .alias('list')
    .description('list file remotes');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/sources/remotes');

    ctx.out.result(body, data =>
      ctx.out.table(data.remotes, REMOTE_COLUMNS, { empty: 'no file remotes' })
    );
  });

  const show = sources
    .command('show')
    .argument('<name>', 'remote name or id')
    .description('show a file remote (never its credential)');

  bind(io, clientOptions(show), async (ctx, name) => {
    const client = await ctx.client();
    const remote = await client.get(`/sources/remotes/${enc(name)}`);

    ctx.out.result(remote);
  });

  const test = sources
    .command('test')
    .argument('<name>', 'remote name or id')
    .description('list the remote root with the stored credential');

  bind(io, clientOptions(test), testRemote);

  const browse = sources
    .command('browse')
    .argument('<name>', 'remote name or id')
    .argument('[path]', 'folder under the remote root', '')
    .description('list a folder on a file remote');

  bind(io, clientOptions(browse), async (ctx, name, path) => {
    const client = await ctx.client();
    const body = await client.get(
      `/sources/remotes/${enc(name)}/browse?path=${enc(path)}`
    );

    ctx.out.result(body, data =>
      ctx.out.table(data.entries, ENTRY_COLUMNS, { empty: 'empty folder' })
    );
  });

  const rm = sources
    .command('rm')
    .alias('remove')
    .argument('<name>', 'remote name or id')
    .description('remove a file remote and its credential');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, name) => {
    await ctx.confirm(`Remove file remote ${name} and its stored credential?`);
    const client = await ctx.client();

    await client.delete(`/sources/remotes/${enc(name)}`);
    ctx.out.result({ name, deleted: true }, () =>
      ctx.out.success(`removed ${name}`)
    );
  });
};

/**
 * The options `sources add` and `sources update` share.
 *
 * @param {Command} command - The command
 * @returns {Command} The command
 */
const connectionOptions = command =>
  command
    .option('--host <host>', 'server name or address')
    .option(
      '--port <n>',
      'port (22 for SSH, 445 for Samba)',
      intArg({ min: 1, max: 65_535 })
    )
    .option('--user <name>', 'login user')
    .option(
      '--root <dir>',
      'folder projects are relative to (default: login folder or share top)'
    )
    .option('--share <name>', 'Samba share')
    .option('--domain <name>', 'Samba domain or workgroup')
    .option(
      '--protection <mode>',
      'Samba: encrypt (default) or sign, for servers that cannot encrypt',
      choice(PROTECTIONS, 'protection')
    )
    .option(
      '--label <labels>',
      'node labels its projects start with when imported',
      list
    )
    .option('--key <key>', 'SSH private key: - (stdin), @file or env:NAME')
    .option(
      '--password <password>',
      'password: - (prompt or stdin), @file or env:NAME'
    );

/**
 * Registers `projects sources add`, `update` and `pin`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} sources - The `projects sources` command
 * @returns {void}
 */
const registerWrites = (io, sources) => {
  const add = connectionOptions(
    sources
      .command('add')
      .argument('<name>', 'lower-case name (letters, digits, . - _)')
      .requiredOption('--kind <kind>', KINDS.join('|'), choice(KINDS, 'kind'))
      .description('add an SFTP server, SCP server or Samba share')
  );

  examples(add, [
    'vespiary projects sources add web --kind sftp --host files.example --user deploy --root /srv/www --key @~/.ssh/deploy',
    'vespiary projects sources add nas --kind smb --host nas.lan --share docs --user me --password -',
  ]);
  bind(
    io,
    clientOptions(
      add.option('--accept-terms', 'accept service terms and usage policies')
    ),
    addRemote
  );

  const update = connectionOptions(
    sources
      .command('update')
      .argument('<name>', 'remote name or id')
      .description(
        "change a remote's fields or replace its credential (a new host or port needs it again)"
      )
  );

  bind(io, clientOptions(update), updateRemote);

  const pin = sources
    .command('pin')
    .argument('<name>', 'remote name or id')
    .option(
      '--fingerprint <SHA256:...>',
      'the key to pin, as the server admin read it'
    )
    .description("pin (or re-pin) an SSH server's host key");

  bind(io, clientOptions(pin, { yes: true }), pinRemote);
};

/**
 * Registers `vespiary projects sources`: the SFTP, SCP and Samba remotes file
 * projects come from.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
const registerSources = (io, projects) => {
  const sources = projects
    .command('sources')
    .description('SFTP, SCP and Samba remotes file projects come from');

  registerReads(io, sources);
  registerWrites(io, sources);
};

/**
 * Registers `vespiary projects sources`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
export const registerProjectSourceCommands = (io, projects) => {
  registerSources(io, projects);
};
