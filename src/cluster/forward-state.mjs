import { mkdir } from 'node:fs/promises';

import { conflict } from '#core/errors.mjs';
import { formatHost } from '#core/net.mjs';
import { generateSshKey, keyTools } from '#git/keys.mjs';
import { runFilesDir } from '#sources/credentials.mjs';

import { FORWARD_PORT } from './constants.mjs';

/** @import { Forward, ForwardTarget, NewForward } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ForwardState, ForwardView } from './types.d.ts' */

/** kv namespace of how each SSH connection is, by its id. */
const STATES = 'cluster-forward-states';

/** @type {ForwardState} */
const CONNECTING = { state: 'connecting', since: null, error: null };

/** The comment of Vespiary's key on a machine, which finds its line again. */
export const KEY_COMMENT = 'vespiary-forward';

/**
 * The primary's address on a machine it holds an SSH connection to.
 *
 * @returns {string} The URL
 */
export const forwardUrl = () => `http://127.0.0.1:${FORWARD_PORT}`;

/**
 * A machine as `ssh` would name it.
 *
 * @param {Pick<ForwardTarget, 'host' | 'port' | 'user'>} target - The machine
 * @returns {string} Such as `me@203.0.113.7`, with any port but 22
 */
export const targetText = ({ host, port, user }) =>
  `${user}@${formatHost(host)}${port === 22 ? '' : `:${port}`}`;

/**
 * Makes the key of a new SSH connection. It goes to the daemon's folder of
 * files that a crash may leave, which the next start removes.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - Where this primary keeps files
 * @param {ForwardTarget} target - The machine
 * @returns {Promise<NewForward>} What the store keeps of it
 */
export const newForward = async ({ paths }, target) => {
  if (process.platform === 'win32') {
    throw conflict(
      'a primary on Windows cannot hold an SSH connection to a node: give it an address that the machine can open'
    );
  }

  const tmpDir = runFilesDir(paths.home);

  await mkdir(tmpDir, { recursive: true, mode: 0o700 });

  const pair = await generateSshKey(keyTools({ tmpDir }), KEY_COMMENT);

  return { target, ...pair };
};

/**
 * Notes how an SSH connection is. In the store, since only the leader holds
 * them and any member may be asked.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @param {Pick<Forward, 'id' | 'changedAt'>} forward - The connection
 * @param {ForwardState} state - How it is
 * @returns {Promise<void>}
 */
export const noteState = ({ services }, { id, changedAt }, state) =>
  services.kv.set(STATES, id, { ...state, changedAt });

/**
 * Forgets how an SSH connection was that ended.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @param {string} id - The connection
 * @returns {Promise<boolean>} Whether anything was known
 */
export const forgetState = ({ services }, id) => services.kv.delete(STATES, id);

/**
 * Forgets how every SSH connection was: a new leader holds none yet.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @returns {Promise<number>} How many there were
 */
export const forgetStates = ({ services }) => services.kv.clear(STATES);

/**
 * The SSH connections of this primary and how each one is.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The services
 * @returns {Promise<ForwardView[]>} The connections
 */
export const forwardViews = async ({ services }) => {
  const forwards = await services.forwards.list();
  /** @type {ForwardView[]} */
  const views = [];

  for (const { id, tokenId, nodeId, name, target, changedAt } of forwards) {
    /** @type {(ForwardState & { changedAt?: number }) | undefined} */
    const noted = await services.kv.get(STATES, id);
    // Until the leader has seen that the machine moved, its note is about the
    // connection to where it was.
    const { state, since, error } =
      noted && noted.changedAt === changedAt ? noted : CONNECTING;

    views.push({
      id: tokenId,
      nodeId,
      name,
      target: targetText(target),
      state,
      since,
      error,
    });
  }

  return views;
};

/**
 * The SSH connection to a node, as its views show it.
 *
 * @param {ForwardView[]} views - Every connection
 * @param {string} nodeId - The node
 * @returns {{ forward?: Omit<ForwardView, 'id' | 'nodeId' | 'name'> }} Nothing
 * for a node that opens this primary itself
 */
export const forwardOf = (views, nodeId) => {
  const view = views.find(item => item.nodeId === nodeId);

  if (!view) {
    return {};
  }

  const { target, state, since, error } = view;

  return { forward: { target, state, since, error } };
};
