import { readFile } from 'node:fs/promises';

import { UNIT_DENIED } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { inNetworks } from '#core/net.mjs';

/** @import { ServiceOptions } from './types.d.ts' */

const RESOLV_CONF = '/etc/resolv.conf';
const FIX =
  'Look names up through systemd-resolved on 127.0.0.53 (docs/deployment/bare-metal.md#cloud-vms)';

const outOfReach = inNetworks(UNIT_DENIED);

/**
 * What is wrong with this machine's nameservers for Vespiary's system units,
 * which do not reach the addresses where clouds hand out credentials. Some
 * clouds answer DNS at the same ones.
 *
 * @param {string} [file] - The resolver configuration
 * @returns {Promise<{ all: boolean, text: string } | null>} Whether that is
 * every nameserver, and what to tell the admin; null when nothing is, or the
 * file cannot be read
 */
export const nameserverProblem = async (file = RESOLV_CONF) => {
  const text = await readFile(file, 'utf8').catch(() => '');
  const servers = [...text.matchAll(/^\s*nameserver\s+(\S+)/gm)].map(
    match => match[1]
  );
  const lost = servers.filter(outOfReach);
  if (lost.length === 0) {
    return null;
  }

  const where = lost.join(' and ');
  const all = lost.length === servers.length;

  return {
    all,
    text: all
      ? `this machine looks up names only at ${where}, where clouds also hand out credentials and which Vespiary's system units therefore do not reach: the daemon and its jobs would find no host. ${FIX}`
      : `Vespiary's system units do not reach the nameserver ${where}, where clouds also hand out credentials, and ask only the others. ${FIX}`,
  };
};

/**
 * Refuses a system unit on a machine where its daemon would find no host,
 * before anything is written or a command to write it is shown. A unit that
 * is only printed is always whole: somebody may be writing it to a file.
 *
 * @param {Pick<ServiceOptions, 'scope' | 'print' | 'resolvConf'>} options - The install
 * @returns {Promise<string[]>} Hints for the admin
 */
export const checkNameservers = async ({ scope, print, resolvConf }) => {
  if (scope !== 'system') {
    return [];
  }

  const problem = await nameserverProblem(resolvConf);
  if (problem?.all && !print) {
    throw invalid(`${problem.text}, then run this again`);
  }

  return problem ? [problem.text] : [];
};
