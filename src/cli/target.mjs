import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { invalid } from '#core/errors.mjs';
import { isRoot } from '#core/owners.mjs';
import { adminEndpoint } from '#core/windows-pipe.mjs';

import { LOOPBACK_URL_HOSTS } from './constants.mjs';
import { readSecret } from './input.mjs';
import { clientConfig } from './root-config.mjs';

/** @import { Io, Output, Target, TargetOptions } from './types.d.ts' */

/**
 * The remote daemon a `--url` names, with its API token.
 *
 * @param {string} url - `--url` or `VESPIARY_URL`
 * @param {TargetOptions} options - The command's target options
 * @param {{ io: Io, out: Output }} context - The I/O and output for warnings
 * @returns {Promise<Target>} The HTTP target
 */
const httpTarget = async (url, options, { io, out }) => {
  const parsed = URL.parse(url);

  if (!parsed) {
    throw invalid(`--url: not a URL: ${url}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('--url must be http(s)://');
  }

  if (parsed.protocol === 'http:' && !LOOPBACK_URL_HOSTS.has(parsed.hostname)) {
    out.warn(
      `${parsed.origin} is plain http: the API token travels unencrypted; use https`
    );
  }

  let token = io.env.VESPIARY_TOKEN ?? null;

  if (options.token !== undefined) {
    token = await readSecret({
      io,
      out,
      flag: '--token',
      value: options.token,
      label: 'API token',
    });
  }

  return {
    kind: 'http',
    url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    token: token || null,
  };
};

/**
 * Where to reach the daemon: `--url` / `VESPIARY_URL` (with `--token` /
 * `VESPIARY_TOKEN`) for a remote node, else the local unix socket (admin role,
 * no token) from `--socket`, `VESPIARY_SOCKET` or the bootstrap config.
 *
 * @param {TargetOptions} options - The command's target options
 * @param {{ io: Io, out: Output }} context - The I/O and output for warnings
 * @returns {Promise<Target>} The daemon to talk to
 */
export const resolveTarget = async (options, { io, out }) => {
  const url = options.url ?? io.env.VESPIARY_URL;

  if (url) {
    return httpTarget(url, options, { io, out });
  }

  if (options.token !== undefined) {
    out.warn(
      '--token is only used with --url; the local socket needs no token'
    );
  }

  const socket = options.socket || io.env.VESPIARY_SOCKET;

  if (socket) {
    return { kind: 'socket', socket: adminEndpoint(socket) };
  }

  const local = {
    env: io.env,
    home: options.home,
    configFile: options.config,
  };

  if (isRoot()) {
    const plain = await clientConfig(local);

    return { kind: 'socket', socket: plain.socket };
  }

  const config = await loadBootstrapConfig(local);

  return { kind: 'socket', socket: config.socket };
};
