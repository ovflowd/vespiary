import { ownBuild } from '#core/build.mjs';
import {
  conflict,
  forbidden,
  hasErrorCode,
  invalid,
  unavailable,
} from '#core/errors.mjs';
import { currentUserName } from '#core/process.mjs';

/** @import { Client } from './types.d.ts' */

/** Accounts below it belong to services, not to people. */
const FIRST_PERSON_UID = 1000;

const WAY_IN =
  'as the user the daemon runs as, create a token once with `vespiary tokens create --for <your name> --allow owner --label laptop`, then set VESPIARY_URL and VESPIARY_TOKEN in your terminal';

/**
 * What the primary says of itself, asked with the user's own way in. The
 * daemon's own user can open its socket but has none of the user's keys, and
 * the user has the keys but usually cannot open the socket.
 *
 * @param {Client} client - The primary
 * @returns {Promise<any>} The answer of `GET /cluster/info`
 */
const readPrimary = async client => {
  const socket = client.target.kind === 'socket';
  const uid = process.getuid?.() ?? 0;

  if (
    socket &&
    process.platform === 'linux' &&
    uid > 0 &&
    uid < FIRST_PERSON_UID
  ) {
    throw invalid(
      `this uses your own SSH keys, which ${currentUserName()}, the user of the daemon, does not have. Run it as yourself: ${WAY_IN}`
    );
  }

  try {
    const info = await client.get('/cluster/info');

    return info;
  } catch (error) {
    throw socket && hasErrorCode(error, 'E_UNAVAILABLE')
      ? unavailable(
          `${currentUserName()} cannot reach the daemon on ${client.describe()}. Start it if it is down. If it runs as another user: ${WAY_IN}`,
          error
        )
      : error;
  }
};

/**
 * Throws unless this CLI may add nodes to the primary and has its code: it
 * installs its own.
 *
 * @param {Client} client - The primary
 * @returns {Promise<void>}
 */
export const checkPrimary = async client => {
  const info = await readPrimary(client);
  const build = await ownBuild();

  if (info.mode === 'satellite') {
    throw invalid('a satellite takes no nodes: add them on its primary');
  }

  if (info.role !== 'admin') {
    throw forbidden(
      'only owners can add a node, and this token may not do everything an owner can'
    );
  }

  if (!build || info.build !== build) {
    throw conflict(
      `this CLI has other code than the primary (build ${build ?? 'unknown'}, there ${info.build ?? 'unknown'}), and it installs its own. Use the version the primary runs, or restart the primary if it was just updated`
    );
  }
};
