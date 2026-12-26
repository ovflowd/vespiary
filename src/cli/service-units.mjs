import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { SOCKET_UNIT } from './constants.mjs';
import { enableUnit } from './service-control.mjs';
/**
 * @import { ServiceOptions, ServiceScope, SystemctlResult } from './types.d.ts'
 */

/**
 * The text of a file.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} Its text, or null when it does not exist
 */
export const readIfExists = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * Writes a unit file when its text changed.
 *
 * @param {string} path - The unit file
 * @param {string} text - Its new text
 * @returns {Promise<'created' | 'updated' | 'unchanged'>} What happened
 */
export const writeUnit = async (path, text) => {
  const previous = await readIfExists(path);

  if (previous === text) {
    return 'unchanged';
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await writeFileAtomic(path, text, { mode: 0o644 });

  return previous === null ? 'created' : 'updated';
};

/**
 * A hint about a socket unit left from a `listen` setting systemd could bind:
 * it would keep holding the old address.
 *
 * @param {ServiceScope} scope - User or system unit
 * @param {string} socketPath - Where the socket unit is
 * @returns {Promise<string[]>} The hint, or none when there is no such unit
 */
export const staleSocketHints = async (scope, socketPath) => {
  const stale = await readIfExists(socketPath);

  if (stale === null) {
    return [];
  }

  const systemctl = scope === 'user' ? 'systemctl --user' : 'systemctl';

  return [
    `listen.host is not an IP address, so systemd cannot hold it; ${socketPath} still holds the old one: ${systemctl} disable --now ${SOCKET_UNIT} && rm ${socketPath}`,
  ];
};

/**
 * Writes the socket unit (when there is one) and the daemon unit, then has
 * systemctl enable and start them.
 *
 * @param {ServiceOptions} options - The install options
 * @param
 * {{ path: string, unit: string, socketPath: string, socketUnit: string | null }}
 * units - The units and where they go
 * @returns
 * {Promise<{ file: 'created' | 'updated' | 'unchanged', socketFile: 'created' | 'updated' | 'unchanged' | null, systemctl: SystemctlResult }>}
 * What happened to each file, and what systemctl did
 */
const writeUnits = async (options, { path, unit, socketPath, socketUnit }) => {
  /** @type {'created' | 'updated' | 'unchanged' | null} */
  let socketFile = null;

  if (socketUnit) {
    socketFile = await writeUnit(socketPath, socketUnit);
  }

  const file = await writeUnit(path, unit);
  const systemctl = await enableUnit({
    scope: options.scope,
    start: options.start ?? true,
    restart: file !== 'unchanged',
    socketFile,
    env: options.env,
  });

  return { file, socketFile, systemctl };
};

export { writeUnits };
