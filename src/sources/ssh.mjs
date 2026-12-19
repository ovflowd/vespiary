import { invalid, unavailable } from '#core/errors.mjs';
import { commandFailure } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';

import { PROBE_TIMEOUT_MS, SSH_CONNECT_TIMEOUT_SEC } from './constants.mjs';
import { fingerprintOf, hostKeyAlias } from './credentials.mjs';

/** @import { FileRemote, HostKey, RunFiles, SourceTools } from './types.d.ts' */

const KEY_TYPES = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/u;

/**
 * The `-o` options every ssh, sftp and scp call gets: no user or system
 * config, only the pinned key accepted, no agent, no forwarding, no
 * connection sharing.
 *
 * @param {FileRemote} remote - The remote
 * @param {RunFiles} files - Its run files
 * @returns {string[]} The arguments
 */
export const sshOptions = (remote, files) => {
  if (!remote.hostKey || !files.knownHosts) {
    throw invalid(
      `pin the host key of ${remote.name} first (vespiary projects sources pin ${remote.name})`
    );
  }

  const auth = files.key
    ? [
        'BatchMode=yes',
        `IdentityFile=${files.key}`,
        'PasswordAuthentication=no',
        'KbdInteractiveAuthentication=no',
      ]
    : [
        // The password comes from the askpass helper, which BatchMode would
        // never ask.
        'BatchMode=no',
        'IdentityFile=none',
        'PubkeyAuthentication=no',
        'PreferredAuthentications=password,keyboard-interactive',
        'NumberOfPasswordPrompts=1',
      ];
  const options = [
    ...auth,
    'IdentitiesOnly=yes',
    'IdentityAgent=none',
    'StrictHostKeyChecking=yes',
    `UserKnownHostsFile=${files.knownHosts}`,
    'GlobalKnownHostsFile=/dev/null',
    `HostKeyAlias=${hostKeyAlias(remote)}`,
    'UpdateHostKeys=no',
    'CheckHostIP=no',
    `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
    'ControlMaster=no',
    'ControlPath=none',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
    'LogLevel=ERROR',
    `User=${remote.user}`,
    `Port=${remote.port ?? 22}`,
  ];

  return ['-F', '/dev/null', ...options.flatMap(option => ['-o', option])];
};

/**
 * The environment of an ssh, sftp or scp call: the base one without an agent
 * socket, plus the askpass helper for password logins.
 *
 * @param {SourceTools} tools - The base environment
 * @param {RunFiles} files - The run files
 * @returns {Record<string, string>} The environment
 */
export const sshEnv = (tools, files) => {
  const { SSH_AUTH_SOCK: _agent, ...base } = tools.env;

  return {
    ...base,
    LC_ALL: 'C',
    ...(files.askpass
      ? { SSH_ASKPASS: files.askpass, SSH_ASKPASS_REQUIRE: 'force' }
      : {}),
  };
};

/**
 * Whether ssh's output says the host key did not match the pin.
 *
 * @param {string} text - stderr
 * @returns {boolean} True on a changed or unknown key
 */
export const isHostKeyFailure = text =>
  /host key verification failed|remote host identification has changed|no \S+ host key is known/iu.test(
    text
  );

/**
 * The host keys a server offers, from `ssh-keyscan`. Nothing is trusted yet:
 * an admin compares a fingerprint before one is pinned.
 *
 * @param {SourceTools} tools - How to run commands
 * @param {{ host: string, port: number | null }} target - The server
 * @returns {Promise<HostKey[]>} Its keys, with fingerprints
 */
export const scanHostKeys = async (tools, target) => {
  const [bin = 'ssh-keyscan', ...lead] = tools.bin.keyscan;
  const result = await tools.run(
    bin,
    [
      ...lead,
      '-T',
      String(SSH_CONNECT_TIMEOUT_SEC),
      '-p',
      String(target.port ?? 22),
      '-t',
      'ed25519,ecdsa,rsa',
      '--',
      target.host,
    ],
    { env: { ...tools.env, LC_ALL: 'C' }, timeoutMs: PROBE_TIMEOUT_MS }
  );
  const keys = result.stdout
    .split('\n')
    .map(line => line.trim().split(/\s+/u))
    .filter(
      parts =>
        parts.length >= 3 &&
        !parts[0]?.startsWith('#') &&
        KEY_TYPES.test(parts[1] ?? '')
    )
    .map(([, type = '', key = '']) => ({
      type,
      key,
      fingerprint: fingerprintOf(key),
    }));

  if (keys.length === 0) {
    throw unavailable(
      `no SSH host key from ${target.host}: ${scrubText(commandFailure(result))}`
    );
  }

  return keys;
};
