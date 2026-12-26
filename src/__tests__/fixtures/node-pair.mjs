import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClusterModule } from '#cluster/index.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { shellQuote } from '#core/shell.mjs';
import { createGitModule } from '#git/index.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { startTestDaemon } from './daemon.mjs';
import { FAKE_AGENT } from './executor.mjs';
import { waitUntil } from './wait.mjs';

/** @import { Module } from '#src/types.d.ts' */
/** @import { TunnelClient, TunnelHub } from '#cluster/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Account } from '../../services/models.d.ts' */

const FAKE_LOGIN = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

/** What the fake CLI saves as its login and prints beside its link. */
export const LOGIN_SECRET = 'NODE-LOGIN-MARKER';

/**
 * A provider CLI for a node: the fake sign-in, whose saved login and noise
 * carry `LOGIN_SECRET` and whose arguments go to `args` in the home, and the
 * fake agent for `codex exec`.
 *
 * @param {string} dir - Where the script goes
 * @returns {Promise<string>} The command
 */
const nodeCli = async dir => {
  const command = join(dir, 'node-cli');
  const run = `${shellQuote(process.execPath)}`;
  await writeFile(
    command,
    `#!/bin/sh
case " $* " in
  *" exec "*) exec ${run} ${shellQuote(FAKE_AGENT)} "$@" ;;
  *" --version "*|*" status "*) exec ${run} ${shellQuote(FAKE_LOGIN)} "$@" ;;
esac
echo "$*" > "\${CODEX_HOME:-$CLAUDE_CONFIG_DIR}/args"
echo "refresh ${LOGIN_SECRET}"
${run} ${shellQuote(FAKE_LOGIN)} "$@" || exit $?
if [ -n "$CODEX_HOME" ]; then
  echo '{"tokens":{"refresh":"${LOGIN_SECRET}"}}' > "$CODEX_HOME/auth.json"
fi
`
  );
  await chmod(command, 0o755);

  return command;
};

/**
 * A primary whose own provider CLIs do not exist, so any sign-in that works
 * ran elsewhere.
 *
 * @returns {Promise<{ primary: TestDaemon, hub: TunnelHub }>} The primary and
 * its tunnels
 */
export const startPrimary = async () => {
  const primary = await startTestDaemon({
    env: { VESPIARY_NODE_NAME: 'primary-box' },
    modules: [
      createProvidersModule({ terminals: startPipeTerminal }),
      // The usual pings: a busy test host must not drop a tunnel by itself.
      createClusterModule(),
      // Nodes ask it for each job's git access.
      createGitModule(),
    ],
  });
  await primary.services.settings.update('providers', {
    claude: { command: '/nonexistent/claude' },
    codex: { command: '/nonexistent/codex' },
  });
  const hub = /** @type {TunnelHub} */ (getTunnelHub(primary.daemon.ctx));

  return { primary, hub };
};

/**
 * Joins a satellite whose provider CLIs are the fake ones to a primary and
 * waits for its tunnel.
 *
 * @param {{ primary: TestDaemon, hub: TunnelHub }} cluster - The primary
 * @param {{ name: string, modules?: Module[] }} options - The node's name and
 * further modules
 * @returns {Promise<{ node: TestDaemon, nodeId: string, tunnel: TunnelClient }>}
 * The satellite, its id and its end of the tunnel
 */
export const joinSatellite = async ({ primary, hub }, { name, modules }) => {
  const { token } = await primary.services.tokens.create({
    label: name,
    role: 'node',
  });
  const node = await startTestDaemon({
    env: {
      VESPIARY_CLUSTER_MODE: 'satellite',
      VESPIARY_PRIMARY_URL: primary.url,
      VESPIARY_NODE_TOKEN: token,
      VESPIARY_NODE_NAME: name,
    },
    modules: [
      createProvidersModule({ terminals: startPipeTerminal }),
      createClusterModule({
        satellite: {
          // Every node calls from one address, which the primary limits.
          intervalMs: 2_000,
          retryMinMs: 50,
          tunnel: { retryMinMs: 20, retryMaxMs: 50 },
        },
      }),
      ...(modules ?? []),
    ],
  });
  const command = await nodeCli(node.home);
  await node.services.settings.update('providers', {
    claude: { command },
    codex: { command },
  });
  const { ctx } = node.daemon;
  const tunnel = /** @type {TunnelClient} */ (getRemoteQueue(ctx)?.tunnel);
  await waitUntil(() => hub.connected(ctx.nodeId) && tunnel.connected(), {
    what: `the tunnel of ${name}`,
  });

  return { node, nodeId: ctx.nodeId, tunnel };
};

/**
 * Adds a login account whose terms an owner accepted.
 *
 * @param {TestDaemon} daemon - Where to add it
 * @param {'claude' | 'codex'} provider - Its provider
 * @param {{ label?: string, weight?: number }} [fields] - Its label and weight
 * @returns {Promise<Account>} The created account.
 */
export const loginAccount = async (daemon, provider, fields = {}) => {
  const { accounts, terms } = daemon.services;
  const account = await accounts.create({
    provider,
    label: 'default',
    authKind: 'cli_login',
    ...fields,
  });
  await terms.record(
    {
      challengeId: 'c',
      via: 'socket',
      person: 'Olive Owner',
      personId: null,
      termsAccepted: true,
      kind: provider,
      version: TERMS[provider].version,
    },
    account.id
  );

  return account;
};
