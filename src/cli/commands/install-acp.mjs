import { invalid } from '#core/errors.mjs';
import { resolveHome } from '#core/paths.mjs';
import { ADAPTER_PACKAGE, ADAPTER_VERSION } from '#providers/acp/constants.mjs';
import {
  ADAPTER_INSTALL_ARGS,
  adapterFolder,
  installAdapter,
  removeAdapters,
} from '#providers/acp/install.mjs';

import { examples } from '../arguments.mjs';
import { bind, optionPath } from '../context.mjs';
import { installTerms } from '../terms.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * Installs the pinned ACP adapter, removes it or says what would be installed.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} provider - Whose adapter
 * @returns {Promise<void>}
 */
const installAcp = async (ctx, provider) => {
  if (provider !== 'claude') {
    throw invalid(`${provider} has no ACP adapter, only claude has`);
  }
  const home = optionPath(ctx, 'home') ?? resolveHome(ctx.io.env);

  if (ctx.opts.remove) {
    await removeAdapters(home);
    ctx.out.success('removed the ACP adapter: jobs use the CLI');
    return;
  }

  const adapter = `${ADAPTER_PACKAGE}@${ADAPTER_VERSION}`;
  const folder = adapterFolder(home);
  if (ctx.opts.print) {
    ctx.out.result({ adapter, folder }, () => {
      ctx.out.line(
        `npm ${ADAPTER_INSTALL_ARGS.join(' ')} of ${adapter} in ${folder}`
      );
    });
    return;
  }

  await installTerms(ctx, provider);
  ctx.out.info(`installing ${adapter}...`);
  const entry = await installAdapter(home, { env: ctx.io.env });
  ctx.out.result({ adapter, entry }, () => {
    ctx.out.success(`${adapter} in ${folder}`);
    ctx.out.line(
      '  next: `vespiary providers acp claude on` makes jobs use it'
    );
  });
};

/**
 * Registers `vespiary install acp`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallAcp = (io, install) => {
  const command = install
    .command('acp')
    .argument('<provider>', 'claude')
    .option('--home <dir>', 'data directory of the target daemon')
    .option('--accept-terms', 'accept service terms and usage policies')
    .option('--remove', 'remove it again')
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description(
      'install the pinned ACP adapter, outside code that sees the login, for this node'
    );

  examples(command, [
    'vespiary install acp claude',
    'vespiary install acp claude --remove',
  ]);
  bind(io, command, installAcp);
};
