import { setTimeout as sleep } from 'node:timers/promises';

import { invalid } from '#core/errors.mjs';
import { connectionKind } from '#web/lib/terms.mjs';

import { enc } from '../arguments.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { CliExit } from '../prompts.mjs';
import { printSignInQr } from '../sign-in-qr.mjs';
import { askTerms } from '../terms.mjs';

/** @import { CommandContext } from '../types.d.ts' */

const POLL_MS = 2000;

/**
 * Follows a device sign-in until it ends, cancelling it on Ctrl-C, from
 * before `--qr` asks for the link's QR code on.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} session - The started session
 * @returns {Promise<any>} The final session
 */
const followDevice = async (ctx, session) => {
  const client = await ctx.client();
  using interrupt = onInterrupt();
  if (ctx.opts.qr) {
    await printSignInQr(ctx, client, `/git/device/${enc(session.id)}/qr`);
  }

  let current = session;
  while (current.state === 'waiting') {
    await sleep(POLL_MS);
    if (interrupt.signal.aborted) {
      await client.delete(`/git/device/${enc(session.id)}`);

      throw new CliExit(130);
    }

    current = await client.post(`/git/device/${enc(session.id)}/poll`, {});
  }

  return current;
};

/**
 * Prints the code to enter, follows the sign-in and reports how it ended.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} session - The started session
 * @returns {Promise<void>}
 */
export const finishSignIn = async (ctx, session) => {
  ctx.out.info(`Open ${session.verificationUri} and enter ${session.userCode}`);
  const done = await followDevice(ctx, session);
  ctx.out.result(done, data =>
    data.state === 'done'
      ? ctx.out.success(`signed in: account ${data.accountId}`)
      : ctx.out.warn(`${data.state}: ${data.detail ?? ''}`)
  );
  if (done.state !== 'done') {
    throw new CliExit(1);
  }
};

/** The host `--cli-login` signs in to when only `--type` names it. */
const CLI_LOGIN_HOSTS = /** @type {Record<string, string>} */ ({
  github: 'github.com',
  gitlab: 'gitlab.com',
});

/** Flags of `git accounts add` that `--cli-login` replaces. */
const CLI_LOGIN_CLASHES = [
  ['secret', '--secret'],
  ['fromGh', '--from-gh'],
  ['fromGlab', '--from-glab'],
  ['method', '--method'],
  ['generate', '--generate'],
  ['appId', '--app-id'],
  ['username', '--username'],
];

/**
 * Signs an account in with gh or glab on the daemon's node: the CLI's own
 * device flow, its login kept apart from anything else on the node.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} label - The account's label
 * @returns {Promise<void>}
 */
export const cliLogin = async (ctx, label) => {
  const { opts } = ctx;
  if (opts.type && opts.type !== 'github' && opts.type !== 'gitlab') {
    throw invalid('--cli-login works with GitHub (gh) and GitLab (glab)');
  }

  const clash = CLI_LOGIN_CLASHES.find(([key]) =>
    key === 'method' ? opts.method !== 'token' : opts[key]
  );
  if (clash) {
    throw invalid(`--cli-login takes no ${clash[1]}`);
  }

  const host = opts.host ?? CLI_LOGIN_HOSTS[opts.type];
  if (!host) {
    throw invalid('--cli-login needs --host, or --type github or gitlab');
  }

  const client = await ctx.client();
  const receipt = await askTerms(
    ctx,
    connectionKind('/git/accounts', { host, hostType: opts.type }) ?? 'git'
  );
  const session = await client.post('/git/device', {
    ...receipt,
    label,
    host,
    method: 'cli',
    ...(opts.type ? { hostType: opts.type } : {}),
    ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
    ...(opts.clientId ? { clientId: opts.clientId } : {}),
    isDefault: Boolean(opts.default),
  });
  await finishSignIn(ctx, session);
};
