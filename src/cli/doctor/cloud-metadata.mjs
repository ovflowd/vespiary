import { UNIT_DENIED } from '#core/constants.mjs';
import { inNetworks } from '#core/net.mjs';
import { runCommand } from '#core/process.mjs';

import { nameserverProblem } from '../cloud-nameservers.mjs';
import { UNIT_NAME } from '../constants.mjs';

/** @import { Check } from '../types.d.ts' */

const CHECK = { id: 'cloud-metadata', label: 'cloud metadata' };

/** The daemon's unit, and any instance of the jobs' and the reviews' ones. */
const UNITS = [
  UNIT_NAME,
  'vespiary-agent@doctor.service',
  'vespiary-review@doctor.service',
];

/** The address nearly every cloud uses, in the middle of its range. */
const COMMON_ADDRESS = '169.254.169.254';

/**
 * The networks of one property.
 *
 * @param {string} shown - What `systemctl show` printed about a unit
 * @param {string} property - Its name
 * @returns {(address: string) => boolean} Whether an address is in them
 */
const networksOf = (shown, property) => {
  const [, value = ''] =
    new RegExp(`^${property}=(.*)$`, 'm').exec(shown) ?? [];

  return inNetworks(
    value.split(' ').filter(range => /^[\da-f.:]+\/\d+$/i.test(range))
  );
};

/**
 * What the installed system units filter, drop-ins included.
 *
 * @param {NodeJS.ProcessEnv} env - The environment systemctl runs in
 * @returns {Promise<{ denied: (address: string) => boolean, allowed: (address:
 * string) => boolean }[]>} Each installed unit's two lists
 */
const unitFilters = async env => {
  const result = await runCommand(
    'systemctl',
    ['show', '--property=LoadState,IPAddressAllow,IPAddressDeny', ...UNITS],
    { env }
  );

  return result.stdout
    .split('\n\n')
    .filter(shown => /^LoadState=loaded$/m.test(shown))
    .map(shown => ({
      denied: networksOf(shown, 'IPAddressDeny'),
      allowed: networksOf(shown, 'IPAddressAllow'),
    }));
};

/**
 * Checks the installed system units keep jobs and the orchestrator from a
 * cloud's metadata service, and that they reach a nameserver.
 *
 * @param {{ env: NodeJS.ProcessEnv, resolvConf?: string }} options - The
 * environment, and another resolver configuration for tests
 * @returns {Promise<Check>} The check
 */
export const cloudMetadataCheck = async ({ env, resolvConf }) => {
  const units = await unitFilters(env);
  if (units.length === 0) {
    return { ...CHECK, status: 'skip', detail: 'no system unit here' };
  }

  const open = UNIT_DENIED.filter(range => {
    const [first = ''] = range.split('/');
    const inside = inNetworks([range])(COMMON_ADDRESS) ? [COMMON_ADDRESS] : [];

    return !units.every(unit => [first, ...inside].every(unit.denied));
  });
  if (open.length > 0) {
    return {
      ...CHECK,
      status: 'warn',
      detail: `the installed units reach ${open.join(', ')}; as root, run vespiary install service --systemd-system again (docs/security.md#cloud-metadata)`,
    };
  }

  // Somebody put it into a drop-in, as docs/security.md says.
  if (units.some(unit => unit.allowed(COMMON_ADDRESS))) {
    return {
      ...CHECK,
      status: 'info',
      detail: `IPAddressAllow= in a drop-in lets a unit reach ${COMMON_ADDRESS}, so what runs there can act as this machine`,
    };
  }

  const problem = await nameserverProblem(resolvConf);
  if (problem) {
    return {
      ...CHECK,
      status: problem.all ? 'fail' : 'warn',
      detail: problem.text,
    };
  }

  return { ...CHECK, status: 'ok', detail: 'out of reach of the units' };
};
