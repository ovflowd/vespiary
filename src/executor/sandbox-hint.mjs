import { join } from 'node:path';

import { shellJoin } from '#core/shell.mjs';

const CONTAINER_DOCS = 'docs/deployment/docker.md#review-isolation';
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
const namespaceRefused = said =>
  /uid map|user namespace|Permission denied|Operation not permitted/i.test(
    said
  );

/** What an owner can do about it on a machine of their own. */
const PROFILE_HINT =
  'on Ubuntu 24.04 and later run as root: ' +
  `${shellJoin(['install', '-m', '0644', PROFILE, INSTALLED_PROFILE])} && ` +
  `apparmor_parser -r ${INSTALLED_PROFILE} (${DOCS})`;

/**
 * The fix for a bubblewrap that the kernel refused the user namespace: the
 * AppArmor profile, or in a container the guide to prepare its host.
 *
 * @param {string} said - What bubblewrap printed
 * @param {boolean} container - Whether this is a container
 * @returns {string | null} The hint, or null for another failure
 */
export const sandboxHint = (said, container) => {
  if (!namespaceRefused(said)) {
    return null;
  }

  return container
    ? `prepare the container's host (${CONTAINER_DOCS})`
    : PROFILE_HINT;
};
