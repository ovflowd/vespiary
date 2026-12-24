import { ACCOUNT_REF, accountId } from '../accounts.mjs';
import { enc } from '../arguments.mjs';
import { KEPT_SECRET } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { CliExit } from '../prompts.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

const TOGGLES = /** @type {const} */ ([
  ['enable', true],
  ['disable', false],
]);

/**
 * Checks that an account's credential works; exits 1 when it does not.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} ref - The account
 * @returns {Promise<void>}
 */
const testAccount = async (ctx, ref) => {
  const client = await ctx.client();
  const id = await accountId(client, ref);
  const result = await client.post(`/accounts/${enc(id)}/test`);

  ctx.out.result(result, data => {
    const detail = data.detail ? `: ${data.detail}` : '';

    if (data.ok) {
      ctx.out.success(`${ref} works${detail}`);
    } else {
      ctx.out.error(`${ref} failed${detail}`);
    }
  });

  if (!result.ok) {
    throw new CliExit(1);
  }
};

/**
 * Registers `accounts enable`, `disable`, `rm` and `test`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} accounts - The `accounts` command
 * @returns {void}
 */
export const registerAccountChecks = (io, accounts) => {
  for (const [name, enabled] of TOGGLES) {
    const command = accounts
      .command(name)
      .argument('<account>', ACCOUNT_REF)
      .description(`${name} an account`);

    bind(io, clientOptions(command), async (ctx, ref) => {
      const client = await ctx.client();
      const id = await accountId(client, ref);
      const account = await client.patch(`/accounts/${enc(id)}`, { enabled });

      ctx.out.result(account, () =>
        ctx.out.success(`${account.provider}/${account.label} ${name}d`)
      );
    });
  }

  const rm = accounts
    .command('rm')
    .alias('remove')
    .argument('<account>', ACCOUNT_REF)
    .description(`delete an account and its secret ${KEPT_SECRET}`);

  bind(io, clientOptions(rm, { yes: true }), async (ctx, ref) => {
    const client = await ctx.client();
    const id = await accountId(client, ref);

    await ctx.confirm(
      `Delete account ${ref}? Satellites it was signed in on from here delete their login too.`
    );
    await client.delete(`/accounts/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`deleted ${ref}`)
    );
  });

  const test = accounts
    .command('test')
    .argument('<account>', ACCOUNT_REF)
    .description('check that the credential works');

  bind(io, clientOptions(test), testAccount);
};
