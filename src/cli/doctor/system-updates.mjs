import { readFile, realpath, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';

import { pathExists } from '#core/file-entry.mjs';
import {
  helperChecksProvenance,
  helperState,
  installCommand,
  INSTALL_HELPER,
  readLastRun,
  runSummary,
} from '#updates/system-updates.mjs';
import { inContainer } from '#updates/system.mjs';

import { formatTime } from '../format.mjs';

/** @import { Check } from '../types.d.ts' */
/** @import { SystemRun } from '#updates/types.d.ts' */

const CHECK = { id: 'system-updates', label: 'system updates' };

/**
 * @typedef {object} SystemUpdatesCheckOptions
 * @property {string | null} home - The data folder, when the config loaded
 * @property {string | null} [agentUser] - `executor.agentUser`, when set
 * @property {NodeJS.ProcessEnv} [env] - The environment
 * @property {(path: string) => Promise<boolean>} [exists] - For tests
 * @property {(path: string) => Promise<string>} [readText] - For tests
 * @property {(path: string) => Promise<string>} [realpath] - For tests
 * @property {(path: string) => Promise<number>} [ownerOf] - The uid owning a
 * path, for tests
 * @property {string | null} [user] - Who runs doctor, for tests
 */

/**
 * The uid owning a path, or null when it cannot be read.
 *
 * @param {(path: string) => Promise<number>} ownerOf - Reads it
 * @param {string} path - The path
 * @returns {Promise<number | null>} The uid
 */
const ownerOrNull = async (ownerOf, path) => {
  try {
    const uid = await ownerOf(path);

    return uid;
  } catch {
    return null;
  }
};

/**
 * Who runs doctor, or null when that is root or unknown.
 *
 * @returns {string | null} The user
 */
const currentUser = () => {
  try {
    const { uid, username } = userInfo();

    return uid === 0 ? null : username;
  } catch {
    return null;
  }
};

/**
 * Adds to the check of an installed helper that agent jobs run as the
 * daemon's user without an agent user, so they could start it unapproved.
 *
 * @param {Check} check - The check of its last run
 * @param {string | null | undefined} agentUser - The agent user, if any
 * @returns {Check} The check
 */
const withAgentUser = (check, agentUser) =>
  agentUser
    ? check
    : {
        ...check,
        status: 'warn',
        detail: `${check.detail}; without an agent user (executor.agentUser), agent jobs run as the daemon's user and could start the helper unapproved: see docs/security.md`,
      };

/**
 * The check of a helper that is installed: its last run.
 *
 * @param {SystemRun | null} run - The last run, if any
 * @returns {Check} The check
 */
const lastRunCheck = run => {
  if (!run) {
    return { ...CHECK, status: 'ok', detail: 'helper installed; no run yet' };
  }

  const when = formatTime(run.finishedAt);

  return run.ok
    ? {
        ...CHECK,
        status: 'ok',
        detail: `helper installed; last run ${when}: ${runSummary(run)}`,
      }
    : {
        ...CHECK,
        status: 'warn',
        detail: `helper installed; last run ${when} failed: ${run.error ?? 'unknown error'}`,
      };
};

/**
 * A warning that ends in the command which installs the helper again.
 *
 * @param {SystemUpdatesCheckOptions} options - The daemon's user and folder
 * @param {string} why - What is wrong with the installed one
 * @returns {Check} The warning
 */
const reinstallCheck = (options, why) => {
  const user = options.user === undefined ? currentUser() : options.user;

  return {
    ...CHECK,
    status: 'warn',
    detail: `${why} run ${installCommand(user, options.home ?? '')}`,
  };
};

/**
 * Whether Vespiary may upgrade this machine's system packages through the
 * root helper, and how its last run went. Off until root installs it, and
 * only on apt systems outside a container.
 *
 * @param {SystemUpdatesCheckOptions} options - The data folder, and stand-ins
 * for tests
 * @returns {Promise<Check>} The check
 */
export const systemUpdatesCheck = async options => {
  const exists = options.exists ?? pathExists;
  const readText = options.readText ?? (path => readFile(path, 'utf8'));
  const ownerOf =
    options.ownerOf ??
    (async path => {
      const info = await stat(path);

      return info.uid;
    });
  const apt = await exists('/usr/bin/apt-get');
  const container = await inContainer({ env: options.env ?? {}, exists });

  if (!apt || container) {
    return {
      ...CHECK,
      status: 'skip',
      detail: 'apt only, outside a container: Updates shows the commands',
    };
  }

  const { home } = options;
  const uid = await ownerOrNull(ownerOf, home ?? '');
  // Without a config, the data folder is unknown: only installed or not.
  const state = await helperState(
    { exists, readText, realpath: options.realpath ?? realpath, uid },
    home ?? ''
  );

  if (state === 'missing') {
    return {
      ...CHECK,
      status: 'skip',
      detail: `off: Updates shows the commands; ${INSTALL_HELPER} lets Vespiary run them, each run approved`,
    };
  }

  if (state === 'mismatch' && home) {
    return reinstallCheck(
      options,
      'the helper was installed for another user or data folder, or by an older Vespiary:'
    );
  }

  const checks = await helperChecksProvenance({ readText });

  if (!checks && home) {
    return reinstallCheck(
      options,
      'the helper installs a Vespiary release without checking its build provenance, so cluster updates do not use it:'
    );
  }

  const run = await readLastRun({ readText });
  const check = lastRunCheck(run);

  return withAgentUser(check, options.agentUser);
};
