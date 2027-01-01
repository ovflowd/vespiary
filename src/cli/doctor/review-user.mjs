import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { localUrl } from '#core/net.mjs';
import { REVIEW_SOCKET_NAME } from '#executor/constants.mjs';
import { keepsPort, requestAgent } from '#executor/isolation.mjs';

import { REVIEW_SHOWN, REVIEW_USER } from '../constants.mjs';
import { lookupReviewUser, reviewUserProblem } from '../review-user.mjs';
import { groupsOf, lookupAccount } from '../service-account.mjs';
import { notAsked } from './agent-port.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { LauncherIdentity } from '#executor/wrapper-types.d.ts' */
/** @import { Check } from '../types.d.ts' */
/** @import { ReviewUser } from '../review-user.mjs' */

const CHECK = { id: 'review-user', label: 'review user' };

const REINSTALL =
  'As root, run vespiary install service --systemd-system again and read its hints';

/** Said with every answer: the user is there, and nothing runs as it. */
const UNUSED =
  'No review runs as it yet, so another job on this machine can still influence a review';

/**
 * @param {LauncherIdentity} identity - What the unit says of its user
 * @param {{ gid: number, daemonGid: number }} expected - The only groups it
 * may have
 * @returns {string | null} What the unit leaves open, or null
 */
const unitProblem = (
  { gid, groups, shown, writable },
  { gid: own, daemonGid }
) => {
  const extra = groups.filter(group => group !== own && group !== daemonGid);
  if (gid !== own || extra.length > 0) {
    return `its processes run in groups it must not have (primary ${gid}, all ${groups.join(', ')})`;
  }

  if (!shown || shown.some(name => !REVIEW_SHOWN.includes(name))) {
    return 'its unit does not hide the data directory';
  }

  return writable.length > 0 ? `it can write ${writable.join(', ')}` : null;
};

/**
 * A unit that systemd could not give its port rule starts all the same, so
 * only a try from inside it tells.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @param {string} socket - The review launcher's socket
 * @returns {Promise<string | null>} What is wrong about the daemon's port, or
 * null, also where there is no port to ask about
 */
const portProblem = async (config, socket) => {
  if (notAsked(config)) {
    return null;
  }

  const { host, port } = config.listen;
  const kept = await keepsPort(socket, localUrl(host, port));
  if (kept) {
    return null;
  }

  return kept === false
    ? "its unit can listen on the daemon's port (docs/security.md#the-api-port)"
    : "its unit did not say whether it is kept from the daemon's port";
};

/**
 * @param {BootstrapConfig} config - The bootstrap config
 * @param {ReviewUser} review - The account
 * @returns {Promise<string | null>} What the launcher or its unit gets wrong,
 * or null
 */
const launcherProblem = async (config, review) => {
  const { executor, home } = config;
  const socket = join(dirname(executor.agentSocket), REVIEW_SOCKET_NAME);
  let reply;
  try {
    reply = await requestAgent(socket, { op: 'identity' });
  } catch (error) {
    return `${/** @type {Error} */ (error).message}. ${REINSTALL}, and run doctor as the daemon's user`;
  }

  if (reply.uid !== review.uid || !reply.identity) {
    return `the launcher at ${socket} does not run as ${REVIEW_USER}. ${REINSTALL}`;
  }

  const info = await stat(home);
  const problem = unitProblem(reply.identity, {
    gid: review.gid,
    daemonGid: info.gid,
  });

  if (problem) {
    return `${problem}. ${REINSTALL}, and look for drop-ins`;
  }

  const open = await portProblem(config, socket);

  return open;
};

/**
 * @param {BootstrapConfig} config - The bootstrap config
 * @param {ReviewUser} review - The account
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<string | null>} Why reviews could not run as it, or null
 */
const setupProblem = async (config, review, env) => {
  if (!config.executor.agentUser) {
    return 'it needs the agent user, which is not set up';
  }

  const agent = await lookupAccount(config.executor.agentUser, env);
  const agentGroups = await groupsOf(config.executor.agentUser, env);
  const { uid, gid } = await stat(config.home);
  const account = reviewUserProblem(review, {
    daemonUid: uid,
    daemonGid: gid,
    agentUid: agent?.uid ?? null,
    agentGroups,
  });
  if (account) {
    return account;
  }

  const launcher = await launcherProblem(config, review);

  return launcher;
};

/**
 * Checks the review user where an admin made one: that it is apart from the
 * daemon and the agent user, and that its unit shows it nothing of the data
 * directory, lets it write nothing there and keeps it from the daemon's port.
 *
 * @param {{ config: BootstrapConfig | null, env: NodeJS.ProcessEnv,
 * platform?: NodeJS.Platform }} options - The config, the environment getent
 * runs in, and the platform for tests
 * @returns {Promise<Check | null>} The check, or null where there is no review
 * user
 */
export const reviewUserCheck = async ({
  config,
  env,
  platform = process.platform,
}) => {
  if (platform !== 'linux' || !config) {
    return null;
  }

  const review = await lookupReviewUser(env);
  if (!review) {
    return null;
  }

  let problem;
  try {
    problem = await setupProblem(config, review, env);
  } catch (error) {
    problem = /** @type {Error} */ (error).message;
  }

  return problem
    ? { ...CHECK, status: 'warn', detail: `${problem}. ${UNUSED}` }
    : {
        ...CHECK,
        status: 'ok',
        detail: `its launcher answers with only its own group and the daemon's, and nothing checked in the data directory or on its PATH is writable for it. ${UNUSED}`,
      };
};
