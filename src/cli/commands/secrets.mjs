import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/** @type {Column[]} */
const SECRET_COLUMNS = [
  { key: 'ref' },
  { key: 'kind' },
  { key: 'label', max: 40 },
  { key: 'fingerprint' },
  { key: 'updated', from: 'updatedAt', format: 'time' },
];

/**
 * The secret's route, accepting an id or a `secret:<id>` ref.
 *
 * @param {string} id - The id or ref
 * @returns {string} `/secrets/<id>`
 */
const secretRoute = id => `/secrets/${enc(id.replace(/^secret:/, ''))}`;

/**
 * Reads a secret value the safe way, prompting by default.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} valueArg - `-`, `@file` or `env:NAME`
 * @returns {Promise<string>} The value
 */
const secretValue = async (ctx, valueArg) => {
  const value = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: 'value',
    value: valueArg ?? true,
  });

  return value;
};

/**
 * Registers `secrets rotate` and `secrets rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} secrets - The `secrets` command
 * @returns {void}
 */
const registerChanges = (io, secrets) => {
  const rotate = secrets
    .command('rotate')
    .argument('<id>', 'id or secret:<id>')
    .argument('[value]', '-, @file or env:NAME')
    .description("replace a secret's value");

  bind(io, clientOptions(rotate), async (ctx, id, valueArg) => {
    const value = await secretValue(ctx, valueArg);
    const client = await ctx.client();
    const meta = await client.put(secretRoute(id), { value });

    ctx.out.result(meta, () =>
      ctx.out.success(`rotated ${meta.ref} (${meta.fingerprint})`)
    );
  });

  const rm = secrets
    .command('rm')
    .alias('remove')
    .argument('<id>', 'secret id or secret:<id> ref')
    .description('delete a secret');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    await ctx.confirm(
      `Delete ${id}? Settings still referring to it stop working.`
    );

    const client = await ctx.client();

    await client.delete(secretRoute(id));
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`deleted ${id}`)
    );
  });
};

/**
 * Registers `vespiary secrets`: encrypted secrets referenced as
 * `secret:<id>`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerSecretCommands = (io, program) => {
  const secrets = program
    .command('secrets')
    .description('encrypted secrets referenced as secret:<id> (never shown)');
  const ls = secrets
    .command('ls')
    .alias('list')
    .description('list secrets (metadata and fingerprint)');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/secrets');

    ctx.out.result(body, data =>
      ctx.out.table(data.secrets, SECRET_COLUMNS, { empty: 'no secrets' })
    );
  });

  const add = secrets
    .command('add')
    .argument(
      '[value]',
      '- (stdin or hidden prompt, default), @file or env:NAME'
    )
    .option('--label <label>', 'what it is')
    .option('--kind <kind>', 'free-form category', 'manual')
    .description(
      'store a secret; prints its secret:<id> ref for use in settings'
    );

  bind(io, clientOptions(add), async (ctx, valueArg) => {
    const value = await secretValue(ctx, valueArg);
    const client = await ctx.client();
    const meta = await client.post('/secrets', {
      value,
      kind: ctx.opts.kind,
      ...(ctx.opts.label ? { label: ctx.opts.label } : {}),
    });

    ctx.out.result(meta, () => ctx.out.line(meta.ref));
  });

  registerChanges(io, secrets);
};
