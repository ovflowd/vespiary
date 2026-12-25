import { invalid } from '#core/errors.mjs';

import { boundAgentUser } from './agent-bounds.mjs';
import { checkNameservers } from './cloud-nameservers.mjs';
import {
  AGENT_SOCKET_UNIT,
  AGENT_USER,
  SOCKET_UNIT,
  UNIT_NAME,
} from './constants.mjs';
import { systemAccount } from './service-account.mjs';
import { staleSocketHints, writeUnits } from './service-units.mjs';
import { stableNodePath } from './system.mjs';
import {
  renderSocketUnit,
  renderUnit,
  socketListenStream,
  unitPath,
} from './systemd.mjs';
export {
  readIfExists,
  writeUnit,
  staleSocketHints,
  writeUnits,
} from './service-units.mjs';
import { lingerHints } from './service-control.mjs';
export {
  runSystemctl,
  socketStartSteps,
  enableUnit,
  lingerHints,
} from './service-control.mjs';
import { installedAgentUser, installAgentLauncher } from './agent-launcher.mjs';
export {
  agentUserExists,
  installedAgentUser,
  installAgentLauncher,
} from './agent-launcher.mjs';
/**
 * @import { ServiceOptions, ServiceResult, ServiceScope } from './types.d.ts'
 */

/**
 * Renders a system unit and collects the hints it needs. Unless printing, it
 * first installs the agent launcher.
 *
 * @param {ServiceOptions} options - The install options
 * @param {{ user: string, userHome: string, hints: string[] }} account - The
 * daemon's account
 * @param {boolean} socket - Whether vespiary.socket holds the address
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareSystemUnit = async (options, account, socket) => {
  const { env, home } = options;
  const { user, userHome } = account;
  const nodePath = await stableNodePath(env);
  const launcher = await installAgentLauncher({
    home,
    user,
    userHome,
    env,
    nodePath,
    port: options.listen.port,
    settingsSeed: options.settingsSeed,
    print: options.print,
  });
  const hints = [...account.hints, ...launcher];
  const agentUser = await installedAgentUser(env);
  const unit = renderUnit({
    scope: 'system',
    home,
    configFile: options.configFile,
    user,
    userHome,
    agentUser,
    socket,
    nodePath,
  });

  if (!agentUser) {
    hints.push(
      `jobs will run as ${user}, which can read master.key and the database; to run them as ${AGENT_USER}, set up the user and ${AGENT_SOCKET_UNIT} (docs/security.md#agent-user) and run this again`
    );
  }

  return { unit, hints };
};

/**
 * Renders the unit, and for a system unit collects the hints it needs.
 *
 * @param {ServiceOptions} options - The install options
 * @param {{ user: string, userHome: string, hints: string[] } | null}
 * account - The daemon's account, null for a user unit
 * @param {boolean} socket - Whether vespiary.socket holds the address
 * @returns {Promise<{ unit: string, hints: string[] }>} The unit and the hints
 */
const prepareUnit = async (options, account, socket) => {
  if (account) {
    return prepareSystemUnit(options, account, socket);
  }

  const nodePath = await stableNodePath(options.env);
  const unit = renderUnit({
    scope: options.scope,
    home: options.home,
    configFile: options.configFile,
    socket,
    nodePath,
  });

  return { unit, hints: [] };
};

/**
 * The command that installs a system unit without this process being root.
 *
 * @param {{ path: string, socketPath: string | null }} paths - Where the
 * units go; no socket path when there is no socket unit
 * @returns {string} The shell command
 */
const sudoInstallCommand = ({ path, socketPath }) => {
  const print = 'vespiary install service --systemd-system --print';

  if (!socketPath) {
    return `${print} | sudo tee ${path} >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now ${UNIT_NAME}`;
  }

  return `${print} | sudo tee ${path} >/dev/null && ${print} socket | sudo tee ${socketPath} >/dev/null && sudo systemctl daemon-reload && sudo systemctl stop ${UNIT_NAME} && sudo systemctl enable --now ${SOCKET_UNIT} ${UNIT_NAME}`;
};

/**
 * What `--print` returns: the units, nothing written.
 *
 * @param
 * {{ scope: ServiceScope, path: string, unit: string, socketPath: string, socketUnit: string | null, hints: string[] }}
 * rendered - The scope, the units and where they would go, and the hints
 * @returns {ServiceResult} The printed units
 */
const printedResult = ({
  scope,
  path,
  unit,
  socketPath,
  socketUnit,
  hints,
}) => {
  const socket = socketUnit
    ? {
        path: socketPath,
        unit: socketUnit,
        file: /** @type {const} */ ('printed'),
      }
    : null;

  return {
    scope,
    path,
    unit,
    file: 'printed',
    socket,
    systemctl: null,
    hints,
  };
};

/**
 * Writes (or prints) the systemd units and enables them: vespiary.service
 * and, when systemd can bind `listen`, vespiary.socket. Never escalates: a
 * system unit needs this process to already be root, otherwise it explains
 * the exact commands to run. As root it also installs the agent launcher
 * units.
 *
 * @param {ServiceOptions} options - The install options
 * @returns {Promise<ServiceResult>} What was written and what systemctl did
 */
export const installService = async options => {
  const { scope, env } = options;
  const nameserverHints = await checkNameservers(options);
  const account = await systemAccount(options);
  const path = unitPath(scope, env);
  const socketPath = unitPath(scope, env, SOCKET_UNIT);
  const listenStream = socketListenStream(options.listen);
  const socketUnit = listenStream ? renderSocketUnit(listenStream) : null;

  if (scope === 'system' && !options.print && process.getuid?.() !== 0) {
    throw invalid(
      `writing ${path} needs root. Run this as root to also install the agent launcher, or: ${sudoInstallCommand({ path, socketPath: socketUnit ? socketPath : null })}`
    );
  }

  const { unit, hints } = await prepareUnit(
    options,
    account,
    socketUnit !== null
  );

  hints.push(...nameserverHints);

  if (options.print) {
    return printedResult({ scope, path, unit, socketPath, socketUnit, hints });
  }

  const boundHints = await boundAgentUser(options);

  hints.push(...boundHints);

  const { file, socketFile, systemctl } = await writeUnits(options, {
    path,
    unit,
    socketPath,
    socketUnit,
  });

  if (!socketUnit) {
    const stale = await staleSocketHints(scope, socketPath);

    hints.push(...stale);
  }

  if (!systemctl.ok) {
    hints.push(
      `systemd is not usable here (${systemctl.detail}); start the daemon with \`vespiary daemon\` instead`
    );
  }

  if (scope === 'user') {
    const linger = await lingerHints();

    hints.push(...linger);
  }

  const socket =
    socketUnit && socketFile
      ? { path: socketPath, unit: socketUnit, file: socketFile }
      : null;

  return { scope, path, unit, file, socket, systemctl, hints };
};
