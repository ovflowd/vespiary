import { once } from 'node:events';
import { Agent } from 'node:http';
import { connect } from 'node:net';

import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { conflict, hasErrorCode, unavailable } from '#core/errors.mjs';
import { agentFetch } from '#core/socket-fetch.mjs';

import {
  ANY_SERVER_USER,
  OLLAMA_USER,
  OVERFLOW_UID,
  RUNTIME_PROBE_TIMEOUT_MS,
} from './constants.mjs';
import { rootIsUncertain, serverOwner, userName } from './server-owner.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ClientRequestArgs } from 'node:http' */
/** @import { Socket } from 'node:net' */
/** @import { LocalRuntime } from '../types.d.ts' */
/** @import { LocalServer } from './types.d.ts' */

/**
 * Whether a user's server gets what Vespiary sends: root's, Ollama's own
 * service user's, the daemon's, and the one the settings name.
 *
 * @param {{ uid: number, name: string | null }} owner - Who runs the server
 * @param {string | null | undefined} serverUser - `providers.<id>.serverUser`
 * @returns {boolean} True when it does
 */
export const recognisedOwner = ({ uid, name }, serverUser) =>
  uid === 0 ||
  uid === process.getuid?.() ||
  name === OLLAMA_USER ||
  (Boolean(serverUser) && (serverUser === name || serverUser === String(uid)));

/**
 * Why the settings may not name a server's user: jobs must not work as it.
 *
 * @param {Settings['providers']} providers - The `providers` section
 * @param {string | null} agentUser - `executor.agentUser`
 * @returns {string | undefined} The reason, or undefined when they may
 */
export const serverUserProblem = (providers, agentUser) =>
  agentUser &&
  LOCAL_PROVIDER_IDS.some(id => providers[id].serverUser === agentUser)
    ? `Jobs work as ${agentUser}: run the model server as another user`
    : undefined;

/**
 * What the owner is told about a server Vespiary does not use.
 *
 * @param {LocalServer} server - The runtime and its settings
 * @param {{ uid: number, name: string | null } | null} owner - Who runs the
 * server, null when the system does not tell
 * @returns {string} Why, and what to do
 */
const refusal = ({ id, url }, owner) => {
  const setting = `vespiary config set providers.${id}.serverUser`;
  if (!owner || owner.uid === OVERFLOW_UID) {
    return `Vespiary cannot tell who runs the server at ${url} and sends it nothing. If every local user of this machine may read prompts and memories, allow any server there: ${setting} '*'`;
  }

  const who = owner.name
    ? `${owner.name} (uid ${owner.uid})`
    : `uid ${owner.uid}`;
  if (owner.name?.startsWith('vespiary-')) {
    return `${who} runs the server at ${url}, a user that jobs and runners work as. Vespiary sends it nothing: stop it there and start your own server`;
  }

  return `${who} runs the server at ${url}. Vespiary sends prompts and memories only to a server of root, ${OLLAMA_USER} or its own user. If this one is yours, and no job or runner works as that user, allow it: ${setting} ${owner.name ?? owner.uid}`;
};

/**
 * What the owner is told about a server that seems to be root's while that is
 * not certain.
 *
 * @param {LocalServer} server - The runtime and its settings
 * @returns {string} Why, and what to do
 */
const rootRefusal = ({ id, url }) =>
  `The server at ${url} seems to be root's, but that is not certain while the kernel has its smc module loaded, so Vespiary sends it nothing. If you do not use SMC, unload it with sudo modprobe -r smc, or restart the machine. Or run the server as ${OLLAMA_USER}, or as a user you name: vespiary config set providers.${id}.serverUser <user>`;

/**
 * Checks who accepted a connection, before anything is written to it. A
 * server on another machine is one a person named in the settings.
 *
 * @param {Socket} socket - The connected socket
 * @param {LocalServer} server - The runtime and its settings
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_CONFLICT` when it is a server Vespiary does not
 * use, `E_UNAVAILABLE` when it hung up, talks first or accepts nothing
 */
const assertRecognised = async (socket, server) => {
  /**
   * Nothing is known of a server that is gone, so it is no other machine's
   * either. One that talks before it was asked is no model server, and while
   * its words wait here, Node does not notice that it hung up.
   */
  const assertThere = () => {
    if (socket.destroyed || !socket.remoteAddress || socket.bytesRead > 0) {
      throw unavailable(`${server.url} hung up, or is no model server`);
    }
  };
  assertThere();
  if (server.serverUser === ANY_SERVER_USER) {
    return;
  }

  const { here, uid } = await serverOwner(socket);
  assertThere();
  if (!here) {
    return;
  }

  if (uid === null) {
    throw conflict(refusal(server, null));
  }

  const uncertain = await (uid === 0 ? rootIsUncertain() : false);
  if (uncertain) {
    throw conflict(rootRefusal(server));
  }

  const name = await userName(uid);
  if (!recognisedOwner({ uid, name }, server.serverUser)) {
    throw conflict(refusal(server, { uid, name }));
  }
};

/**
 * Connects to a model server and checks who runs it.
 *
 * @param {{ host: string, port: number }} address - Where it listens
 * @param {LocalServer} server - The runtime and its settings
 * @returns {Promise<Socket>} The connection, nothing sent on it yet
 */
const connectRecognised = async ({ host, port }, server) => {
  const socket = connect({ host, port });
  // A server may hang up while it is looked at; the request then fails.
  socket.on('error', () => {});
  try {
    await once(socket, 'connect', {
      signal: AbortSignal.timeout(RUNTIME_PROBE_TIMEOUT_MS),
    });
    await assertRecognised(socket, server);
  } catch (error) {
    socket.destroy();
    throw error;
  }

  return socket;
};

/** Gives every request a connection of its own, whose other end was checked. */
class RecognisedAgent extends Agent {
  /** @param {LocalServer} server - The runtime and its settings */
  constructor(server) {
    super();
    this.server = server;
  }

  /**
   * Opens a connection for a request.
   *
   * @param {ClientRequestArgs} options - Where to
   * @param {(error: Error | null, socket: any) => void} [done] - Takes it
   * @returns {undefined} Nothing: `done` gets the connection
   */
  createConnection(options, done) {
    const address = {
      host: String(options.host).replaceAll(/^\[|\]$/g, ''),
      port: Number(options.port),
    };
    void this.#open(address, done);
  }

  /**
   * Connects, then hands over the connection or why there is none.
   *
   * @param {{ host: string, port: number }} address - Where to
   * @param {Parameters<Agent['createConnection']>[1]} done - Takes it
   * @returns {Promise<void>}
   */
  async #open(address, done) {
    /** @type {any} */
    let socket;
    let failure = null;
    try {
      socket = await connectRecognised(address, this.server);
    } catch (error) {
      failure = /** @type {Error} */ (error);
    }

    done?.(failure, socket);
  }
}

/**
 * The server a runtime's settings name. Whatever reaches it takes the address
 * from here, OpenCode too, so the checked address is the one in use. With
 * `https:` the certificate decides, and it names the host as written.
 *
 * @param {Pick<LocalRuntime, 'id' | 'defaultUrl'>} runtime - The runtime
 * @param {Record<string, any>} settings - `providers.<id>`
 * @returns {LocalServer} The server
 */
export const serverOf = ({ id, defaultUrl }, settings) => {
  const url = new URL(String(settings.url ?? defaultUrl));
  if (url.protocol === 'http:' && url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
  }

  return { id, url: url.origin, serverUser: settings.serverUser };
};

/**
 * `fetch` for one local model server. Every connection to this machine is
 * checked first, and a request only goes out on a checked one. An `https:`
 * server proves itself with its certificate.
 *
 * @param {LocalServer} server - The runtime and its settings
 * @returns {typeof fetch} Fetches from that server
 */
export const localFetch = server => {
  const agent = new RecognisedAgent(server);

  return async (input, init) => {
    const url = new URL(String(input));

    return url.protocol === 'http:'
      ? agentFetch(agent, url, /** @type {any} */ (init))
      : fetch(input, init);
  };
};

/**
 * Why a CLI that connects by itself must not be started or typed into now:
 * its server is not one Vespiary uses, or nothing answers there.
 *
 * @param {LocalServer} server - The runtime and its settings
 * @returns {Promise<string | null>} The reason, or null when it may run
 */
export const serverProblem = async server => {
  const { protocol, hostname, port } = new URL(server.url);
  if (protocol !== 'http:') {
    return null;
  }

  try {
    const socket = await connectRecognised(
      { host: hostname.replaceAll(/^\[|\]$/g, ''), port: Number(port || 80) },
      server
    );
    socket.destroy();

    return null;
  } catch (error) {
    return hasErrorCode(error, 'E_CONFLICT')
      ? /** @type {Error} */ (error).message
      : `nothing answers at ${server.url}`;
  }
};
