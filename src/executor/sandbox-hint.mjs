import { join } from 'node:path';

import { shellJoin } from '#core/shell.mjs';

const DOCS = 'docs/deployment/bare-metal.md#codexs-sandbox-on-ubuntu';

/** The AppArmor profile for bwrap in this package, and where it goes. */
const PROFILE = join(import.meta.dirname, '../../deploy/apparmor/bwrap');
const INSTALLED_PROFILE = '/etc/apparmor.d/bwrap';

/**
 * Whether the kernel refused bubblewrap its user namespace.
 *
 * @param {string} said - What bubblewrap printed
 * @returns {boolean} True for a missing permission
 */
export const namespaceRefused = said =>
  /uid map|user namespace|Permission denied|Operation not permitted/i.test(
    said
  );

/** What an owner can do about it on a machine of their own. */
export const PROFILE_HINT =
  'on Ubuntu 24.04 and later run as root: ' +
  `${shellJoin(['install', '-m', '0644', PROFILE, INSTALLED_PROFILE])} && ` +
  `apparmor_parser -r ${INSTALLED_PROFILE} (${DOCS})`;
