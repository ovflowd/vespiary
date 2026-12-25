import { DOCS, hardening, METADATA_DENY } from '../claude/units.mjs';
import { RUNNERS_SLICE } from '../constants.mjs';
import {
  CODEX_LOGIN_UNIT,
  CODEX_PAIR_UNIT,
  CODEX_RESET_UNIT,
  CODEX_UNIT,
  CODEX_USER_PREFIX,
  START_MARKER,
} from './constants.mjs';
import { codexLayout } from './manifest.mjs';
import { CODEX_CREDENTIALS_DIR } from './scripts.mjs';

/** @import { CodexManifest, InstallOptions } from '../types.d.ts' */

/**
 * What every Codex unit of an instance shares: its user, its home and
 * CODEX_HOME, and a filesystem it can write only there. No
 * `RestrictNamespaces=`: Codex's sandbox (bubblewrap) needs user, mount, pid
 * and net namespaces.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {string[]} The lines
 */
const instanceLines = manifest => {
  const layout = codexLayout(manifest);

  return [
    `Slice=${RUNNERS_SLICE}`,
    `User=${CODEX_USER_PREFIX}%i`,
    `Group=${CODEX_USER_PREFIX}%i`,
    `Environment=HOME=${layout.root}/home/%i`,
    `Environment=CODEX_HOME=${layout.root}/home/%i/.codex`,
    'ProtectSystem=strict',
    // The Coder VM keeps runners under /home, which this would hide.
    ...(layout.root.startsWith('/home/') ? [] : ['ProtectHome=yes']),
    `ReadWritePaths=${layout.root}/home/%i ${layout.root}/work/%i`,
    `SocketBindDeny=tcp:${manifest.daemonPort}`,
    METADATA_DENY,
    ...hardening(manifest),
  ];
};

/**
 * The lines that make CODEX_HOME, as the instance's user in its own home,
 * and copy the config.toml the daemon wrote into it on every start.
 *
 * @param {CodexManifest} manifest - The install
 * @param {string} [prefix] - `-` when a missing file may be ignored
 * @returns {string[]} The lines
 */
const installConfig = (manifest, prefix = '') => {
  const { root } = codexLayout(manifest);

  return [
    `ExecStartPre=/usr/bin/install -d -m 0700 -- ${root}/home/%i/.codex`,
    `ExecStartPre=${prefix}/usr/bin/install -m 0600 -- ${root}/config/%i/config.toml ${root}/home/%i/.codex/config.toml`,
  ];
};

/**
 * `vespiary-codex@.service`: one Codex remote-control server as its own user,
 * experimental. SIGINT is what Codex handles: the app-server drains running
 * turns on it, the foreground mode ends them at once.
 *
 * @param {CodexManifest} manifest - The install
 * @param {Pick<InstallOptions, 'memoryMax' | 'cpuQuota'>} limits - Per
 * instance
 * @returns {string} The unit
 */
export const renderCodexUnit = (manifest, limits) => {
  const layout = codexLayout(manifest);

  return [
    '# One Codex remote-control instance (%i), experimental: one CODEX_HOME, one ChatGPT login, reachable by the',
    '# devices paired with it. Not a pool. Rendered by `vespiary install runners --kind codex`. No dependency on',
    '# vespiary.service: restarting the daemon never touches it.',
    '',
    '[Unit]',
    'Description=Vespiary Codex remote control %i (experimental)',
    `Documentation=${DOCS}`,
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=15min',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    ...instanceLines(manifest),
    `WorkingDirectory=${layout.root}/work/%i`,
    // Root's copy of the MCP token, never the daemon's file: systemd reads
    // an EnvironmentFile as root, following links, and hands it to every
    // command, root's included. The flags reach Codex through codex-run.
    `EnvironmentFile=-${CODEX_CREDENTIALS_DIR}/%i.env`,
    `ExecStartPre=+${layout.binDir}/codex-credential %i`,
    ...installConfig(manifest),
    // The status reader trusts only what follows the newest marker.
    `ExecStartPre=/bin/echo ${START_MARKER}`,
    `ExecStart=${layout.binDir}/codex-run %i`,
    `StandardOutput=append:${layout.root}/logs/codex-%i.log`,
    'StandardError=inherit',
    'Restart=on-failure',
    'RestartSec=10',
    'KillSignal=SIGINT',
    // Only the server gets SIGINT; commands its sessions run are not
    // signalled until the drain is over.
    'KillMode=mixed',
    'TimeoutStopSec=5min',
    `MemoryMax=${limits.memoryMax}`,
    `CPUQuota=${limits.cpuQuota}`,
    'TasksMax=4096',
    '',
  ].join('\n');
};

/**
 * A drop-in on an instance user's `user-<uid>.slice`, where a service
 * manager of its own would run, outside the units.
 *
 * @returns {string} The drop-in
 */
export const renderCodexUserSliceDropIn = () =>
  ['[Slice]', METADATA_DENY, ''].join('\n');

/**
 * `vespiary-codex-pair@.service`: asks the running server of an instance for
 * a short-lived manual pairing code. Its output goes to a file only the
 * daemon can read, which empties it at once.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {string} The unit
 */
export const renderCodexPairUnit = manifest => {
  const layout = codexLayout(manifest);

  return [
    '# A manual pairing code for Codex instance %i: run by the daemon on an admin request. The code goes to a file',
    '# only the daemon reads, never to a log. Rendered by `vespiary install runners --kind codex`.',
    '',
    '[Unit]',
    'Description=Vespiary Codex pairing code for instance %i',
    `Documentation=${DOCS}`,
    '',
    '[Service]',
    'Type=oneshot',
    ...instanceLines(manifest),
    `ExecStart=${layout.binary} remote-control pair --json`,
    `StandardOutput=truncate:${layout.outDir}/pair-%i.json`,
    `StandardError=append:${layout.root}/logs/codex-%i.log`,
    'TimeoutStartSec=90',
    '',
  ].join('\n');
};

/**
 * `vespiary-codex-login@.service`: `codex login --device-auth` as the
 * instance user, so the ChatGPT login lands in its CODEX_HOME and nowhere
 * else. The daemon reads the link and code from the output.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {string} The unit
 */
export const renderCodexLoginUnit = manifest => {
  const layout = codexLayout(manifest);

  return [
    '# Signs Codex instance %i in to ChatGPT with a device code, into its own CODEX_HOME. Started by the daemon on',
    '# an admin request. Rendered by `vespiary install runners --kind codex`.',
    '',
    '[Unit]',
    'Description=Vespiary Codex sign-in for instance %i',
    `Documentation=${DOCS}`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=exec',
    ...instanceLines(manifest),
    ...installConfig(manifest, '-'),
    `ExecStart=${layout.binary} login --device-auth`,
    `StandardOutput=truncate:${layout.outDir}/login-%i.txt`,
    'StandardError=inherit',
    'Restart=no',
    // Codex's device code expires after 15 minutes.
    'RuntimeMaxSec=16min',
    '',
  ].join('\n');
};

/**
 * `vespiary-codex-reset@.service`: signs an instance out and empties its
 * CODEX_HOME and work directory, as the instance user, once no pool uses
 * it. Its ChatGPT login, its remote-control enrollment, threads and files
 * go; devices paired with it lose their way in, though the Codex app still
 * lists them until revoked there.
 *
 * @param {CodexManifest} manifest - The install
 * @returns {string} The unit
 */
export const renderCodexResetUnit = manifest => {
  const layout = codexLayout(manifest);
  const dirs = `${layout.root}/home/%i ${layout.root}/work/%i`;

  return [
    '# Signs Codex instance %i out and empties its CODEX_HOME and work directory: run by the daemon once no pool',
    '# uses the instance. Rendered by `vespiary install runners --kind codex`.',
    '',
    '[Unit]',
    'Description=Vespiary Codex reset of instance %i',
    `Documentation=${DOCS}`,
    `Conflicts=${CODEX_UNIT}@%i.service ${CODEX_LOGIN_UNIT}@%i.service ${CODEX_PAIR_UNIT}@%i.service`,
    '',
    '[Service]',
    'Type=oneshot',
    ...instanceLines(manifest),
    `ExecStart=-${layout.binary} logout`,
    // Tools leave read-only directories behind; make them deletable first.
    `ExecStart=/usr/bin/chmod -R u+rwX -- ${dirs}`,
    `ExecStart=/usr/bin/find ${dirs} -mindepth 1 -delete`,
    `ExecStart=/usr/bin/install -d -m 0700 -- ${layout.root}/home/%i/.codex`,
    `StandardOutput=append:${layout.root}/logs/codex-%i.log`,
    'StandardError=inherit',
    'TimeoutStartSec=120',
    '',
  ].join('\n');
};

/**
 * The polkit rule: the daemon may drive the installed instances' servers,
 * and start the pairing, sign-in and reset oneshots, nothing else.
 *
 * @param {CodexManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The rule
 */
export const renderCodexPolkitRule = (manifest, vespiaryUser) => {
  const instances = manifest.instances.map(item => item.n).join('|');

  return `// Written by \`vespiary install runners --kind codex\`. Lets ${vespiaryUser} manage the Codex remote-control
// instances, ask them for pairing codes and sign-ins, and reset them, on the installed units only.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units" || subject.user !== "${vespiaryUser}") {
    return polkit.Result.NOT_HANDLED;
  }
  var unit = action.lookup("unit") || "";
  var verb = action.lookup("verb") || "";
  var server = /^${CODEX_UNIT}@(${instances})\\.service$/.test(unit);
  var oneshot = /^(${CODEX_PAIR_UNIT}|${CODEX_LOGIN_UNIT}|${CODEX_RESET_UNIT})@(${instances})\\.service$/.test(unit);
  if (server && ["start", "stop", "restart", "reset-failed"].indexOf(verb) >= 0) {
    return polkit.Result.YES;
  }
  if (oneshot && ["start", "stop", "reset-failed"].indexOf(verb) >= 0) {
    return polkit.Result.YES;
  }
  return polkit.Result.NOT_HANDLED;
});
`;
};
