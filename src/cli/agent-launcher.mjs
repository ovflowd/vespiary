import { join } from 'node:path';

import { createPaths } from '#core/paths.mjs';
import { runCommand } from '#core/process.mjs';
import { POOL_SLICE } from '#executor/pool/cgroup.mjs';

import {
  MEMORY_SOCKET_UNIT,
  readInstalledCapacity,
} from './capacity-units.mjs';
import { createClient } from './client.mjs';
import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  SYSTEM_UNIT_DIR,
} from './constants.mjs';
import { runSystemctl } from './service-control.mjs';
import { writeUnit } from './service-units.mjs';
import { renderAgentUnits } from './systemd.mjs';
/**
 * @import { ServiceOptions } from './types.d.ts'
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
  const group = user;
  const units = renderAgentUnits({
    limits,
    poolMax,
    poolJobMax,
    home,
    user,
    group,
    userHome,
    nodePath,
    port,
  });

  for (const [name, text] of Object.entries(units)) {
    await writeUnit(join(SYSTEM_UNIT_DIR, name), text);
  }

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

  const exists = await agentUserExists(env);

  return exists
    ? hints
    : [
        ...hints,
        `jobs run as the agent user once it exists: useradd --system --no-create-home --home-dir /nonexistent --gid ${group} --shell /usr/sbin/nologin ${AGENT_USER}, then run this again`,
      ];
};
