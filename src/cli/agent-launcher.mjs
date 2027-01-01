import { join } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';
import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { POOL_SLICE } from '#executor/pool/cgroup.mjs';

import { boundJobUser } from './agent-bounds.mjs';
import {
  MEMORY_SOCKET_UNIT,
  readInstalledCapacity,
} from './capacity-units.mjs';
import { createClient } from './client.mjs';
import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  REVIEW_SOCKET_UNIT,
  REVIEW_USER,
  SYSTEM_UNIT_DIR,
} from './constants.mjs';
import {
  hiddenFromReview,
  lookupReviewUser,
  reviewUserProblem,
} from './review-user.mjs';
import { groupsOf } from './service-account.mjs';
import { runSystemctl } from './service-control.mjs';
import { writeAgentUnits } from './service-units.mjs';
import { renderAgentUnits, renderReviewUnits } from './systemd.mjs';
/**
 * @import { AgentUnitOptions, ServiceOptions } from './types.d.ts'
 * @import { ReviewUser } from './review-user.mjs'
 */

/**
 * Whether the agent user exists on this machine.
 *
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<boolean>} True when it exists
 */
export const agentUserExists = async env => {
  const result = await runCommand('getent', ['passwd', AGENT_USER], { env });

  return result.code === 0;
};

/**
 * The agent user for a system unit, once it exists and its launcher socket is
 * installed (deploy/systemd/vespiary-agent.socket). A unit naming it before
 * then would lease no jobs.
 *
 * @param {NodeJS.ProcessEnv} env - The environment the checks run in
 * @returns {Promise<string | null>} The agent user, or null
 */
export const installedAgentUser = async env => {
  const exists = await agentUserExists(env);

  if (!exists) {
    return null;
  }

  const socket = await runCommand(
    'systemctl',
    ['show', '--property=LoadState', '--value', AGENT_SOCKET_UNIT],
    { env }
  );
  const loaded = socket.code === 0 && socket.stdout.trim() === 'loaded';

  return loaded ? AGENT_USER : null;
};

/**
 * @param {string[]} args - What to ask getent for
 * @param {NodeJS.ProcessEnv} env - The environment it runs in
 * @returns {Promise<number | null>} The id in the entry, or null without one
 */
const idOf = async (args, env) => {
  const result = await runCommand('getent', args, { env });

  return result.code === 0 ? Number(result.stdout.split(':')[2]) : null;
};

/**
 * @param {AgentUnitOptions} options - The launcher options
 * @param {ReviewUser} review - The account
 * @param {NodeJS.ProcessEnv} env - The environment the commands run in
 * @returns {Promise<string | null>} Why its units must not be written, or null
 */
const reviewInstallProblem = async (options, review, env) => {
  const agentUid = await idOf(['passwd', AGENT_USER], env);
  if (agentUid === null) {
    return `${REVIEW_USER} is not set up: the agent user comes first`;
  }

  const daemonUid = await idOf(['passwd', options.user], env);
  const daemonGid = await idOf(['group', options.group], env);
  if (daemonGid === null) {
    return `${REVIEW_USER} is not set up: there is no group ${options.group}`;
  }

  const agentGroups = await groupsOf(AGENT_USER, env);
  const account = reviewUserProblem(review, {
    daemonUid,
    daemonGid,
    agentUid,
    agentGroups,
  });
  if (account) {
    return account;
  }

  const hidden = await hiddenFromReview(options.home, [
    options.nodePath ?? process.execPath,
    CLI_ENTRY,
  ]);

  return (
    hidden &&
    `the review unit could not start ${hidden}, which is in a part of ${options.home} that it does not show: install Node.js and Vespiary outside that directory, such as in /usr/local`
  );
};

/**
 * Installs the review launcher where an admin made the review user, and does
 * nothing at all where nobody did.
 *
 * @param {AgentUnitOptions} options - The launcher options
 * @param {NodeJS.ProcessEnv} env - The environment the commands run in
 * @returns {Promise<string[]>} Hints for the admin
 */
const installReviewLauncher = async (options, env) => {
  const review = await lookupReviewUser(env);
  if (!review) {
    return [];
  }

  const problem = await reviewInstallProblem(options, review, env);
  if (problem) {
    const socket = join(SYSTEM_UNIT_DIR, REVIEW_SOCKET_UNIT);
    const left = await pathExists(socket);

    return [
      left
        ? `${problem}. The review units of an earlier install are still there; until this is fixed, disable them: systemctl disable --now ${REVIEW_SOCKET_UNIT}`
        : `${problem}. The review launcher was not installed`,
    ];
  }

  const kept = await writeAgentUnits(
    SYSTEM_UNIT_DIR,
    renderReviewUnits(options)
  );
  const bounded = await boundJobUser(REVIEW_USER, { env, port: options.port });
  const enabled = await runSystemctl(
    [['daemon-reload'], ['enable', '--now', REVIEW_SOCKET_UNIT]],
    env
  );
  const failed = enabled.ok
    ? []
    : [`could not enable ${REVIEW_SOCKET_UNIT} (${enabled.detail})`];

  return [...kept, ...bounded, ...failed];
};

/**
 * A system install as root also writes and enables the agent launcher, so jobs
 * run as the agent user once it exists. Creating that user is left to the
 * admin: the hint has the command.
 *
 * @param
 * {{ home: string, user: string, userHome: string, env: NodeJS.ProcessEnv, nodePath: string, port: number, settingsSeed?: ServiceOptions['settingsSeed'], print?: boolean }}
 * options - The daemon's home, its account and that account's home, the
 * Node.js binary the units start, the daemon's port; `print` skips the install
 * @returns {Promise<string[]>} Hints for the admin
 */
export const installAgentLauncher = async ({
  home,
  user,
  userHome,
  env,
  nodePath,
  port,
  settingsSeed,
  print,
}) => {
  if (print) {
    return [];
  }

  const client = createClient({
    kind: 'socket',
    socket: createPaths(home).socket,
  });
  const { current, limits, poolMax, poolJobMax } = await readInstalledCapacity(
    client,
    settingsSeed
  );
  const hints = current
    ? []
    : [
        'daemon unavailable, installed agent limits from seed settings or defaults',
      ];
  const options = {
    limits,
    poolMax,
    poolJobMax,
    home,
    user,
    group: user,
    userHome,
    nodePath,
    port,
  };
  const units = renderAgentUnits(options);
  const kept = await writeAgentUnits(SYSTEM_UNIT_DIR, units);
  hints.push(...kept);

  const enabled = await runSystemctl(
    [
      ['daemon-reload'],
      ['enable', '--now', POOL_SLICE, AGENT_SOCKET_UNIT, MEMORY_SOCKET_UNIT],
    ],
    env
  );

  if (!enabled.ok) {
    return [`could not enable ${AGENT_SOCKET_UNIT} (${enabled.detail})`];
  }

  const review = await installReviewLauncher(options, env);
  hints.push(...review);
  const exists = await agentUserExists(env);

  return exists
    ? hints
    : [
        ...hints,
        `jobs run as the agent user once it exists: useradd --system --no-create-home --home-dir /nonexistent --gid ${user} --shell /usr/sbin/nologin ${AGENT_USER}, then run this again`,
      ];
};
