import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { FORWARD_PORT } from '#cluster/constants.mjs';
import { KEY_COMMENT, targetText } from '#cluster/forward-state.mjs';
import { isLoopbackHost } from '#cluster/primary.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import { enc } from './arguments.mjs';
import { DAEMON_POLL_MS } from './constants.mjs';
import { AGAIN, reasonOf } from './node-machine.mjs';
import { tell } from './output.mjs';

/** @import { ForwardTarget } from '#services/types.d.ts' */
/** @import { Machine, NodeProbe } from './node-types.d.ts' */
/** @import { Client, CommandContext } from './types.d.ts' */

/** What the primary's key starts on the machine, whatever it asks for. */
const FORWARD_SH = join(import.meta.dirname, '../cluster/forward.sh');

/** How long the primary may take to get into the machine. */
const FORWARD_WAIT_MS = 30_000;

/**
 * Rewrites the user's authorized_keys without Vespiary's line and with the one
 * given, if any. It is replaced in one step, since whoever cannot sign in with
 * it is locked out. Links to a file elsewhere stay.
 */
const EDIT_KEYS = `set -eu
umask 077
home=$1 line=$2
mkdir -p "$home" "$HOME/.ssh"
keys=$(readlink -f "$HOME/.ssh/authorized_keys")
trap 'rm -f "$keys.vespiary"' EXIT
touch "$keys"
cp -p "$keys" "$keys.vespiary"
{
  grep -v ' ${KEY_COMMENT}$' "$keys" || [ $? -eq 1 ]
  [ -z "$line" ] || printf '%s\\n' "$line"
} >"$keys.vespiary"`;

/**
 * Puts the line there, the script it runs from standard input, and which
 * primary it is for: each has the same address on its nodes.
 */
const PUT_KEY = `${EDIT_KEYS}
cat >"$home/forward.sh"
printf '%s\\n' "$3" >"$home/forward.primary"
mv "$keys.vespiary" "$keys"`;

/** Takes both back, with the files and folders that are empty then. */
const TAKE_KEY = `${EDIT_KEYS}
mv "$keys.vespiary" "$keys"
rm -f "$home/forward.sh" "$home/forward.pid" "$home/forward.primary"
[ -s "$keys" ] || rm "$keys"
rmdir "$HOME/.ssh" "$home" 2>/dev/null || true`;

/**
 * The line in authorized_keys for the primary's key. With it the key can have
 * the one port and start the one script, and nothing else: `permitopen` needs
 * a port, so it names one that nobody has.
 *
 * @param {string} publicKey - The key, with its comment
 * @param {string} home - Where Vespiary keeps its data on the machine
 * @returns {string} The line
 */
export const authorizedKey = (publicKey, home) => {
  const command = shellJoin(['sh', join(home, 'forward.sh')]);

  return `restrict,port-forwarding,permitlisten="127.0.0.1:${FORWARD_PORT}",permitopen="127.0.0.1:1",command="${command.replaceAll('"', '\\"')}" ${publicKey}`;
};

/**
 * Whether other machines certainly cannot use an address of the primary: it is
 * this one's loopback, or would show the node's token to others.
 *
 * @param {string} url - The address
 * @returns {boolean} True when they cannot
 */
export const isOnlyHere = url => {
  const { protocol, hostname } = new URL(url);

  return protocol === 'http:' || isLoopbackHost(hostname);
};

/**
 * Where the primary finds the machine: what the user's own ssh makes of the
 * name they gave, and the host key read over the connection it has verified.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} host - What the user gave `--ssh`
 * @param {NodeProbe} facts - What the machine has
 * @returns {Promise<ForwardTarget>} The machine
 */
export const findTarget = async (ctx, host, { user, hostKey }) => {
  const result = await runCommand('ssh', ['-G', '--', host], {
    env: ctx.io.env,
  });

  if (result.code !== 0) {
    throw unavailable(`ssh does not know ${host}: ${reasonOf(result)}`);
  }

  const settings = new Map(
    result.stdout.split('\n').map(line => {
      const [name = '', ...value] = line.split(' ');

      return [name, value.join(' ')];
    })
  );
  const via = ['proxyjump', 'proxycommand']
    .map(name => settings.get(name))
    .find(value => value && value !== 'none');

  if (via) {
    throw invalid(
      `${host} cannot open this primary, and your ssh reaches it through another program or machine (${via}), which the primary cannot do. Such a machine needs an address of the primary that it can open: give it with --join-url, or set instance.publicUrl`
    );
  }

  if (!hostKey) {
    throw invalid(
      `${host} has no /etc/ssh/ssh_host_ed25519_key.pub, by which the primary would know it. Run \`sudo ssh-keygen -A\` there`
    );
  }

  return {
    host: settings.get('hostname') ?? host,
    port: Number(settings.get('port')),
    user,
    hostKey,
  };
};

/**
 * Lets the primary's key in on the machine.
 *
 * @param {Machine} machine - The machine
 * @param {string} home - Where Vespiary keeps its data there
 * @param {{ publicKey: string, primary: string }} access - The key, and the
 * node id of the primary
 * @returns {Promise<void>}
 */
export const letIn = async ({ host, run }, home, { publicKey, primary }) => {
  const script = await readFile(FORWARD_SH, 'utf8');
  const line = authorizedKey(publicKey, home);
  const result = await run(
    shellJoin(['sh', '-c', PUT_KEY, 'sh', home, line, primary]),
    script
  );

  if (result.code !== 0) {
    throw unavailable(
      `could not let the primary in on ${host}: ${reasonOf(result)}. ${AGAIN}`
    );
  }
};

/**
 * The command that takes back what `letIn` did.
 *
 * @param {string} home - Where Vespiary keeps its data there
 * @returns {string} The command
 */
export const shutOut = home =>
  shellJoin(['sh', '-c', TAKE_KEY, 'sh', home, '']);

/**
 * Waits until the primary has its connection to a machine. The first tries may
 * come before the key is there.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} host - The machine
 * @param {(forward: any) => boolean} isIt - Finds the connection
 * @param {AbortSignal} signal - Aborts on Ctrl-C
 * @returns {Promise<void>}
 */
export const waitForward = async (ctx, host, isIt, signal) => {
  const client = await ctx.client();
  const deadline = Date.now() + FORWARD_WAIT_MS;
  let error = null;

  tell(
    ctx,
    `${host} cannot open this primary, so the primary connects to it...`
  );

  while (Date.now() < deadline) {
    const { forwards } = await client.get('/nodes/forwards');
    const forward = forwards.find(isIt);

    if (forward?.state === 'connected') {
      return;
    }

    error = forward?.error ?? error;
    await sleep(DAEMON_POLL_MS, undefined, { signal });
  }

  throw unavailable(
    `${host} cannot open this primary, and the primary cannot connect to ${host} over SSH either. ${error ?? 'It did not try yet.'}`
  );
};

/**
 * Brings the connection to a node back before anything else needs it: after
 * the machine moved or was set up anew, or its line for the key is gone.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Machine} machine - The machine
 * @param {{ facts: NodeProbe, node: any, primary: string }} known - What it
 * has, its node with the connection, and the node id of the primary
 * @param {AbortSignal} signal - Aborts on Ctrl-C
 * @returns {Promise<void>}
 */
export const repairForward = async (ctx, machine, known, signal) => {
  const { host } = machine;
  const { facts, node, primary } = known;
  const target = await findTarget(ctx, host, facts);
  const { state, target: before } = node.forward;

  if (state === 'connected' && before === targetText(target)) {
    return;
  }

  /** @type {Client} */
  const client = await ctx.client();
  const { forward } = await client.patch(`/nodes/${enc(node.id)}/forward`, {
    forward: target,
  });

  await letIn(machine, facts.home, { ...forward, primary });
  await waitForward(ctx, host, item => item.nodeId === node.id, signal);
};

/**
 * Ends the connection to a node that opens the primary itself by now.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Machine} machine - The machine
 * @param {{ facts: NodeProbe, node: any }} known - What it has, and its node
 * @returns {Promise<void>}
 */
export const endForward = async (ctx, machine, { facts, node }) => {
  const client = await ctx.client();

  await client.patch(`/nodes/${enc(node.id)}/forward`, { forward: null });
  await machine.undo(shutOut(facts.home));
};
