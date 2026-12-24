import { join } from 'node:path';

import { isForwardUrl } from '#cluster/forward-port.mjs';
import { forwardUrl } from '#cluster/forward-state.mjs';
import { isLoopbackHost, parsePrimaryUrl } from '#cluster/primary.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { shellJoin } from '#core/shell.mjs';

import { enc } from '../arguments.mjs';
import { CANCELLED_EXIT_CODE } from '../constants.mjs';
import { onInterrupt } from '../interrupt.mjs';
import { printNode, waitOnline } from '../node-added.mjs';
import {
  endForward,
  findTarget,
  isOnlyHere,
  letIn,
  repairForward,
  shutOut,
  waitForward,
} from '../node-forward.mjs';
import {
  askPrimary,
  checkMachine,
  finishSetup,
  install,
  joinNode,
  letsIn,
  lookAt,
  openMachine,
  packSelf,
  wrongAddress,
} from '../node-machine.mjs';
import { setupOptions } from '../node-setup.mjs';
import { tell } from '../output.mjs';
import { checkPrimary } from '../primary-check.mjs';
import { CliExit } from '../prompts.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ForwardTarget } from '#services/types.d.ts' */
/** @import { Machine, NodeProbe } from '../node-types.d.ts' */
/** @import { Client, CommandContext } from '../types.d.ts' */

/**
 * @typedef {object} JoiningNode
 * @property {NodeProbe} facts - What the machine has
 * @property {string} [name] - The node's name, if given
 * @property {any} known - Its node here, if this primary lists it
 * @property {string[]} members - The nodes that are this primary
 */

/**
 * @typedef {object} Session
 * @property {Machine} machine - The machine, as the user who signs in
 * @property {Machine} daemon - The machine, as the user of its daemon
 * @property {AsyncDisposableStack} undo - Takes back what was done there,
 * unless the machine joins
 * @property {AbortSignal} signal - Aborts on Ctrl-C
 */

/**
 * Creates the code that lets one machine join, and the command with it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [name] - The new node's name
 * @param {ForwardTarget} [forward] - The machine, when the primary has to
 * connect to it
 * @returns {Promise<any>} The answer of `POST /nodes/join-tokens`
 */
export const createJoinCode = async (ctx, name, forward) => {
  const client = await ctx.client();

  return client.post('/nodes/join-tokens', {
    name,
    capabilities: ctx.opts.capabilities ?? ['agents'],
    ...(ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {}),
    ...(ctx.opts.joinUrl ? { url: ctx.opts.joinUrl } : {}),
    ...(forward ? { forward } : {}),
  });
};

/**
 * Whether the user gave an address that a node opens without the primary's SSH
 * connection.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {boolean} False without `--join-url`
 */
const hasOwnWay = ({ opts }) =>
  Boolean(opts.joinUrl) && !isForwardUrl(opts.joinUrl);

/**
 * The primary's address as `init --join` writes it. Refuses plain http, as
 * that does without `--insecure`.
 *
 * @param {string} url - The address
 * @param {string} otherwise - What to do instead for a primary on plain http
 * @returns {string} It without a trailing slash
 */
const joinAddress = (url, otherwise) => {
  const { protocol, hostname, href } = parsePrimaryUrl(url, {
    allowInsecure: true,
  });

  if (protocol === 'http:' && !isLoopbackHost(hostname)) {
    throw invalid(
      `${url} is plain http, which would show the node's token to others. Use https. ${otherwise}`
    );
  }

  return href.replace(/\/+$/, '');
};

/**
 * Where `init --join` puts a node's token.
 *
 * @param {NodeProbe} facts - What the machine has
 * @returns {string} The file there
 */
const tokenFileOf = ({ home }) => join(home, 'node-token');

/**
 * Whether the machine's own token opens this primary at the address the
 * machine has from before. Throws when it opens another one. The node is that
 * one's then, also while this primary still lists it: a machine that moved
 * keeps its node id.
 *
 * @param {Machine} machine - The machine
 * @param {JoiningNode} node - What it has
 * @returns {Promise<boolean>} False also when it has no address
 */
const checkOwner = async (machine, { facts, members }) => {
  const { primaryUrl } = facts;

  if (!primaryUrl) {
    return false;
  }

  const { status, nodeId, ours } = await askPrimary(
    machine,
    { url: primaryUrl, tokenFile: tokenFileOf(facts) },
    members
  );

  // A website may answer every path with 200.
  if (status === 200 && nodeId && !ours) {
    throw conflict(
      `${machine.host} is a node of another primary (${primaryUrl})`
    );
  }

  return ours;
};

/**
 * The command for a machine that is a node here already: it keeps its token.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Machine} machine - The machine
 * @param {JoiningNode} node - What it has, and its name if given
 * @returns {Promise<string | null>} The command, or null when its token ended
 */
const rejoinCommand = async (ctx, machine, node) => {
  const { facts, name, known, members } = node;
  const tokenFile = tokenFileOf(facts);

  // The SSH connection ends with the token, and nothing answers there now.
  if (
    !ctx.opts.joinUrl &&
    !known.forward &&
    isForwardUrl(facts.primaryUrl ?? '')
  ) {
    return null;
  }

  if (!facts.hasToken) {
    throw conflict(
      `${machine.host} lost its node token or keeps it somewhere else than ${tokenFile}, so this cannot update it. Do that there, or run \`vespiary nodes rm ${facts.nodeId}\` first and it joins with a new one`
    );
  }

  // While its token holds the node id, a join with a new code is refused.
  const url = joinAddress(
    ctx.opts.joinUrl ?? facts.primaryUrl,
    'To keep plain http, update Vespiary on the machine itself'
  );
  const valid = await letsIn(machine, { url, tokenFile }, members);

  return valid
    ? shellJoin([
        'vespiary',
        'init',
        '--join',
        url,
        '--token',
        `@${tokenFile}`,
        ...(name ? ['--node-name', name] : []),
      ])
    : null;
};

/**
 * Throws when the machine may be another primary's: its token did not open this
 * one at the address it has. Every primary has the same address at the end of
 * an SSH connection, so there the machine has a note of whose it is.
 *
 * @param {string} host - The machine
 * @param {JoiningNode} node - What it has
 * @param {string} url - Where it would find this primary
 * @returns {void}
 */
const checkFree = (host, { facts, known, members }, url) => {
  const { primaryUrl } = facts;

  if (primaryUrl && isForwardUrl(primaryUrl)) {
    if (!members.includes(facts.forwardPrimary)) {
      throw conflict(
        `${host} is a node of another primary, which connects to it over SSH. Remove it there first. If that primary is gone, write ${members[0]} into ${join(facts.home, 'forward.primary')} on the machine and run this again`
      );
    }

    return;
  }

  // Somebody may have written it by hand, in another form than `init` does.
  const written = URL.parse(primaryUrl ?? '')?.href.replace(/\/+$/, '');

  if (primaryUrl && written !== url) {
    const remove = known ? `run \`vespiary nodes rm ${facts.nodeId}\`, ` : '';

    throw conflict(
      `${host} is set up for ${primaryUrl}, which may be another primary: the token it has does not open this one there. If that is an address of this primary, run this again with --join-url ${primaryUrl}. If the machine is no longer a node there, ${remove}set cluster.primaryUrl in ${join(facts.home, 'config.yaml')} on it to ${url}, and run this again`
    );
  }
};

/**
 * Whether the machine can open the primary at the address in a new code. An
 * address that the user gave is taken as it is, and checked later.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Machine} machine - The machine
 * @param {any} created - The code
 * @returns {Promise<boolean>} False when nothing answers there
 */
const opensPrimary = async (ctx, machine, { url, token }) => {
  if (ctx.opts.joinUrl) {
    return true;
  }

  // On the machine, whoever listens there would get the code.
  if (isOnlyHere(url)) {
    return false;
  }

  const { error } = await askPrimary(machine, { url, token: token.token }, []);

  return !error;
};

/**
 * A new code that opens this primary from the machine. When the machine cannot
 * open the primary, the primary connects to it, and the code opens the primary
 * at the machine's end of that connection. The code never goes to the address
 * the machine has from before: whoever is there by now could join with it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Session} session - The machine
 * @param {JoiningNode & { isOurs: boolean }} node - What it has, and whether
 * its own token opens this primary
 * @param {{ id?: string }} code - Where to note the code, which the caller ends
 * when anything fails
 * @returns {Promise<any>} The code
 */
const newCode = async (ctx, { daemon, undo, signal }, node, code) => {
  const { host } = daemon;
  const { facts, name, members, isOurs } = node;
  let created = await createJoinCode(ctx, name);

  code.id = created.token.id;

  const opens = await opensPrimary(ctx, daemon, created);
  const url = opens
    ? joinAddress(
        created.url,
        'For a private network you trust, run `vespiary nodes add` without --ssh and add --insecure to the command it prints'
      )
    : forwardUrl();

  if (!isOurs) {
    checkFree(host, node, url);
  }

  if (!opens) {
    const target = await findTarget(ctx, host, facts);

    await endCode(ctx, created.token.id);
    created = await createJoinCode(ctx, name, target);
    code.id = created.token.id;
    undo.defer(() => daemon.undo(shutOut(facts.home)));
    await letIn(daemon, facts.home, {
      ...created.forward,
      primary: members[0],
    });
    await waitForward(ctx, host, item => item.id === code.id, signal);
  }

  const { token } = created.token;
  const valid = await letsIn(daemon, { url, token }, members);

  if (!valid) {
    throw wrongAddress(host, url);
  }

  return created;
};

/**
 * How the machine joins, checked from there before anything of Vespiary
 * changes on it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Session} session - The machine
 * @param {JoiningNode} node - What it has
 * @param {{ id?: string }} code - Where to note a new code, which the caller
 * ends when anything fails
 * @returns {Promise<{ command: string, created?: any }>} The command, and the
 * new code in it
 */
const planJoin = async (ctx, session, node, code) => {
  const { daemon } = session;
  const isOurs = await checkOwner(daemon, node);

  // A machine of the setup script always joins with that script's own command.
  if (node.known && !node.facts.prepared) {
    const command = await rejoinCommand(ctx, daemon, node);

    if (command) {
      return { command };
    }
  }

  const created = await newCode(ctx, session, { ...node, isOurs }, code);

  return { command: created.command, created };
};

/**
 * Ends the join code of a machine that did not join, and with it the token
 * made from it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The code
 * @returns {Promise<void>}
 */
const endCode = async (ctx, id) => {
  try {
    const client = await ctx.client();

    await client.delete(`/tokens/${enc(id)}`);
  } catch (error) {
    ctx.out.warn(
      `the join code ${id} still works for up to 24 hours, end it with \`vespiary tokens revoke ${id}\`: ${/** @type {Error} */ (error).message}`
    );
  }
};

/**
 * Sets the machine up over its open connection.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Session} session - The machine
 * @param {JoiningNode} node - What it has
 * @param {{ command: string, created?: any }} plan - How it joins
 * @returns {Promise<string>} The node's id
 */
const setUp = async (ctx, session, { facts, name, known }, plan) => {
  const { machine, daemon, undo } = session;
  let id;

  if (facts.prepared) {
    const { url, token } = plan.created;

    tell(ctx, 'Joining...');
    id = await finishSetup(machine, daemon, {
      url,
      code: token.token,
      options: setupOptions(name, ctx.opts.capabilities),
    });
  } else {
    tell(ctx, `Installing Vespiary on ${machine.host}...`);

    const tarball = await packSelf(ctx);

    await install(machine, facts, tarball);
    tell(ctx, 'Joining...');
    id = await joinNode(machine, facts, plan.command);
  }

  // It is a node now, and needs what was done there.
  undo.move();

  if (known?.forward && hasOwnWay(ctx)) {
    await endForward(ctx, daemon, { facts, node: known });
  }

  // From here on it has to run without this session.
  await machine.close();

  return id;
};

/**
 * What this primary knows of the machine.
 *
 * @param {Client} client - The primary
 * @param {NodeProbe} facts - What the machine has
 * @returns {Promise<Pick<JoiningNode, 'known' | 'members'>>} Its node, if it is
 * one, and the nodes that are this primary
 */
const lookUp = async (client, { nodeId }) => {
  /** @type {{ nodes: any[] }} */
  const { nodes } = await client.get('/cluster/status');

  return {
    known: nodes.find(node => node.role === 'satellite' && node.id === nodeId),
    members: nodes
      .filter(node => node.role !== 'satellite')
      .map(node => node.id),
  };
};

/**
 * The error for a running node that the setup script made: this neither
 * updates it nor gives it another way to the primary.
 *
 * @param {string} host - The machine
 * @param {any} node - Its node
 * @returns {VespiaryError} The error
 */
const leftAlone = (host, { id, forward }) => {
  const remove = `run \`vespiary nodes rm ${id}\` first`;

  return conflict(
    forward
      ? `the primary connects to ${host} over SSH, and only a new join gives a machine of the setup script an address instead: ${remove}, then this again`
      : `Vespiary runs on ${host} as a system service. To update it, use Cluster update: vespiary updates cluster. If its token has ended, ${remove} and it joins again`
  );
};

/**
 * Brings the primary's connection to a node back, where it has one. That is
 * all this can do for a node that the setup script made.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Session} session - The machine
 * @param {JoiningNode} node - What it has
 * @returns {Promise<boolean>} Whether there is nothing left to do
 */
const reconnect = async (ctx, { daemon, signal }, node) => {
  const { host } = daemon;
  const { facts, known, members } = node;
  const done = Boolean(known && facts.prepared && facts.systemService);
  const mends = known?.forward && !hasOwnWay(ctx);

  if (done && !mends) {
    throw leftAlone(host, known);
  }

  if (mends) {
    const [primary = ''] = members;

    await repairForward(ctx, daemon, { facts, node: known, primary }, signal);
  }

  if (done) {
    const { id, lastSeenAt: seenAt } = known;
    const client = await ctx.client();

    tell(ctx, `The primary reaches ${host}. Waiting for the node...`);

    const expected = { host, id, seenAt, prepared: true };
    const back = await waitOnline(client, expected, signal);

    await printNode(ctx, { host, node: back, isNew: false }, facts);
  }

  return done;
};

/**
 * Runs `nodes add --ssh`: makes a node of a Linux machine the user can open
 * with `ssh`, without root there, or updates one that is a node already. It
 * also finishes a machine that the setup script made and could not join.
 * Every check comes before the first change.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} [name] - The node's name
 * @returns {Promise<void>}
 */
export const provisionNode = async (ctx, name) => {
  const host = ctx.opts.ssh;
  const client = await ctx.client();

  await checkPrimary(client);
  tell(ctx, `Looking at ${host}...`);

  using interrupt = onInterrupt();
  const { signal } = interrupt;
  /** @type {{ id?: string }} */
  const code = {};

  try {
    await using machine = await openMachine(ctx, host, signal);
    await using undo = new AsyncDisposableStack();
    const { facts, daemon } = await lookAt(machine);

    checkMachine(host, facts);

    const session = { machine, daemon, undo, signal };
    const seen = await lookUp(client, facts);
    const { known } = seen;
    const node = { facts, name, ...seen };
    const done = await reconnect(ctx, session, node);

    if (done) {
      return;
    }

    const plan = await planJoin(ctx, session, node, code);
    const { capabilities, ttl } = ctx.opts;

    // With a new code, --ttl does count.
    if (known && (capabilities || (ttl && !code.id))) {
      ctx.out.warn(
        `${known.name} is a node already, and --capabilities and --ttl only count when a machine joins. To change what it does: vespiary nodes capabilities ${known.id}`
      );
    }

    const id = await setUp(ctx, session, node, plan);
    const joined = await waitOnline(
      client,
      { host, id, startedAt: known?.startedAt, prepared: facts.prepared },
      signal
    );

    await printNode(ctx, { host, node: joined, isNew: !known }, facts);
  } catch (error) {
    if (code.id) {
      await endCode(ctx, code.id);
    }

    throw signal.aborted
      ? new CliExit(CANCELLED_EXIT_CODE, 'cancelled')
      : error;
  }
};
