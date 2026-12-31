import { setTimeout as sleep } from 'node:timers/promises';

import { unavailable } from '#core/errors.mjs';
import { shellJoin } from '#core/shell.mjs';
import { AGENT_NAMES } from '#providers/install-plan.mjs';
import { getProvider } from '#providers/registry.mjs';

import { DAEMON_POLL_MS, NODE_ONLINE_WAIT_MS } from './constants.mjs';
import { SANDBOX_DOCS } from './doctor/sandbox.mjs';
import { AGAIN } from './node-machine.mjs';

/** @import { NodeProbe } from './node-types.d.ts' */
/** @import { Client, CommandContext } from './types.d.ts' */

/**
 * @typedef {object} Expected
 * @property {string} host - The machine
 * @property {string} id - Its node id
 * @property {boolean} prepared - Whether the setup script made it
 * @property {number} [startedAt] - When its daemon last joined before
 * @property {number} [seenAt] - When the primary last heard of it, for a node
 * that goes on without a new start
 */

/**
 * Waits until the primary sees the node join, with the code just installed.
 * The setup script installed a release, which can be other code.
 *
 * @param {Client} client - The primary
 * @param {Expected} expected - The node
 * @param {AbortSignal} signal - Aborts on Ctrl-C
 * @returns {Promise<any>} The node
 */
export const waitOnline = async (client, expected, signal) => {
  const { host, id, startedAt, seenAt, prepared } = expected;
  const deadline = Date.now() + NODE_ONLINE_WAIT_MS;

  /**
   * Whether the primary has heard of the node since then.
   *
   * @param {any} node - The node as the primary lists it
   * @returns {boolean} True once it has
   */
  const isBack = node =>
    seenAt === undefined
      ? node.startedAt !== startedAt
      : node.lastSeenAt > seenAt;

  while (Date.now() < deadline) {
    const { nodes } = await client.get('/cluster/status');
    const node = nodes.find((/** @type {any} */ item) => item.id === id);

    if (node && (prepared || node.sameBuild) && isBack(node)) {
      return node;
    }

    await sleep(DAEMON_POLL_MS, undefined, { signal });
  }

  const log = prepared
    ? 'sudo journalctl -u vespiary -n 50'
    : 'journalctl --user -u vespiary.service -n 50';
  const code = prepared ? '' : " with this primary's code";

  throw unavailable(
    `${host} did not come online${code} within ${NODE_ONLINE_WAIT_MS / 1000} seconds. Its log says why: ${shellJoin(['ssh', host, log])}. ${AGAIN}`
  );
};

/**
 * The command that signs in an agent on a new node, with its CLI: that asks
 * for the provider's terms, which only a person can accept.
 *
 * @param {any} provider - The provider most jobs use
 * @param {string} host - The machine
 * @param {boolean} prepared - Whether its daemon is a system service, which
 * notices a new CLI at once only when it starts
 * @returns {string | null} The command, or null when the provider has no CLI
 * to sign in
 */
const signInCommand = (provider, host, prepared) => {
  if (!AGENT_NAMES.includes(provider)) {
    return null;
  }

  const vespiary = prepared
    ? 'sudo -iu vespiary vespiary'
    : '~/.local/bin/vespiary';
  // Without a guided sign-in, `accounts add` prints the CLI's own command.
  const guided = getProvider(provider).login?.flows.length ? ' --login' : '';
  const steps = [
    `${vespiary} install agents ${provider}`,
    `${vespiary} accounts add ${provider} --cli-login${guided}`,
    ...(prepared ? ['sudo systemctl restart vespiary'] : []),
  ];

  return shellJoin(['ssh', '-t', host, steps.join(' && ')]);
};

/**
 * Warns about what comes with a node that runs jobs.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ name: string, provider: string }} node - Its name, and the
 * provider most jobs use
 * @param {NodeProbe} facts - What the machine had
 * @returns {void}
 */
const warnOfJobs = (
  { out },
  { name, provider },
  { user, codexBlocked, prepared }
) => {
  if (!prepared) {
    out.warn(
      `jobs on ${name} run as ${user}, as its daemon does, so they can read its node token and sign-ins`
    );
  }

  out.warn(
    `${name} gets the Git login of each project it works on. Until nodes work without one, use a GitHub App for projects that run on other machines`
  );

  if (provider === 'codex' && codexBlocked) {
    out.warn(
      `Codex cannot run commands on ${name} until root installs an AppArmor profile there: ${SANDBOX_DOCS}`
    );
  }
};

/**
 * Prints the node, and for a new one what is left to do.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ host: string, node: any, isNew: boolean }} added - The machine and
 * its node
 * @param {NodeProbe} facts - What the machine had
 * @returns {Promise<void>}
 */
export const printNode = async (ctx, { host, node, isNew }, facts) => {
  const { out } = ctx;
  /** @type {string | null} */
  let signIn = null;

  if (isNew && node.capabilities.includes('agents')) {
    const client = await ctx.client();
    const { value } = await client.get('/settings/swarm');
    const { provider } = value;

    signIn = signInCommand(provider, host, facts.prepared);
    warnOfJobs(ctx, { name: node.name, provider }, facts);
  }

  out.result({ node, signIn }, () => {
    out.success(`${node.name} is online (${node.id})`);

    if (signIn) {
      out.line('If its agents are not signed in there yet, it runs no jobs:');
      out.line(`  ${signIn}`);
    }
  });
};
