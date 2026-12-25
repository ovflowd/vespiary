import { DOCS, METADATA_DENY } from '#runners/claude/units.mjs';
import { RUNNERS_SLICE } from '#runners/constants.mjs';
import { CI_UNIT, CI_USER_PREFIX } from '#runners/github/constants.mjs';
import { CI_START_DIR, githubInstall } from '#runners/github/slot-scripts.mjs';
import { runnerLayout } from '#runners/manifest.mjs';

export {
  githubInstall,
  renderSlotCredential,
  renderSlotPrepare,
  renderSlotRun,
  renderSlotCleanup,
} from '#runners/github/slot-scripts.mjs';
export { renderJobHook } from '#runners/github/job-hook.mjs';
export { renderCiEnv } from '#runners/github/environment.mjs';

/** @import { RunnerManifest } from '#runners/types.d.ts' */

/**
 * `vespiary-ci@.service`: one GitHub Actions slot, one job, as its own
 * user. The daemon starts it with a fresh single-use JIT config each time
 * and never restarts it; after the job, root cleans everything the slot
 * user left.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The unit
 */
export const renderCiUnit = manifest => {
  const layout = runnerLayout(manifest);
  const github = githubInstall(manifest);

  return [
    '# One GitHub Actions runner slot (%i) as its own user: one job, then root cleans the slot. The daemon starts it',
    "# with a single-use JIT config in a 0600 file; root moves that file out of the daemon's reach, checks it and hands",
    '# a copy to the slot user only. Rendered by `vespiary install runners --kind github`. No dependency on',
    '# vespiary.service: restarting the daemon never touches a running job.',
    '',
    '[Unit]',
    'Description=Vespiary GitHub Actions runner slot %i',
    `Documentation=${DOCS}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=exec',
    `Slice=${RUNNERS_SLICE}`,
    `User=${CI_USER_PREFIX}%i`,
    `Group=${CI_USER_PREFIX}%i`,
    // Not an EnvironmentFile: systemd reads one again for every command,
    // root's cleanup included, so a missing file would stop the cleanup from
    // running, and a daemon-written one would give root's commands the
    // daemon's LD_PRELOAD. Not LoadCredential either: systemd reads its
    // source as root, following links, from a directory the daemon writes.
    `Environment=VESPIARY_CI_START=${CI_START_DIR}/%i.start`,
    `Environment=VESPIARY_CI_REGISTER=${CI_START_DIR}/%i.register`,
    `Environment=HOME=${layout.ciDir}/home/%i`,
    `Environment=RUNNER_TOOL_CACHE=${layout.ciDir}/slots/%i/tools`,
    `Environment=AGENT_TOOLSDIRECTORY=${layout.ciDir}/slots/%i/tools`,
    // A runner too old for GitHub exits 7 instead of a generic 1.
    'Environment=ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1',
    `Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=${layout.ciBin}/job-started`,
    `Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${layout.ciBin}/job-completed`,
    `Environment=VESPIARY_CI_EVENTS=${layout.ciDir}/events/%i`,
    'UMask=0077',
    `ExecStartPre=+${layout.ciBin}/slot-credential %i`,
    `ExecStartPre=${layout.ciBin}/slot-prepare %i`,
    // The registration token could register more runners for an hour: gone
    // before the listener, and any job step, runs as the slot user.
    `ExecStartPre=+/bin/rm -f -- ${CI_START_DIR}/%i.register`,
    `ExecStart=${layout.ciBin}/slot-run %i`,
    `ExecStopPost=+${layout.ciBin}/slot-cleanup %i`,
    `StandardOutput=append:${layout.logsDir}/ci-%i.log`,
    'StandardError=inherit',
    'Restart=no',
    'KillMode=control-group',
    // Above the cleanup's own bounds (Docker prune 5 min, then the process
    // wait and the deletes): a cleanup systemd kills partway leaves the slot
    // out of service.
    'TimeoutStopSec=10min',
    `MemoryMax=${github.memoryMax}`,
    `CPUQuota=${github.cpuQuota}`,
    'TasksMax=4096',
    METADATA_DENY,
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'RestrictSUIDSGID=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=yes',
    'LockPersonality=yes',
    `InaccessiblePaths=-${manifest.vespiaryHome} -/run/vespiary-agent -/run/vespiary-signer -/etc/vespiary/bootstrap.yaml -${layout.root}/config -${layout.root}/orders`,
    '',
  ].join('\n');
};

/**
 * A slot's drop-in: its rootless Docker, when the install has it. `%U` would
 * name the service manager's uid, not the slot user's, so each slot gets its
 * own.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {{ uid: number }} slot - The slot
 * @returns {string} The drop-in
 */
export const renderCiSlotDropIn = (manifest, slot) =>
  [
    '[Service]',
    ...(githubInstall(manifest).docker === 'rootless'
      ? [
          `Environment=XDG_RUNTIME_DIR=/run/user/${slot.uid}`,
          `Environment=DOCKER_HOST=unix:///run/user/${slot.uid}/docker.sock`,
        ]
      : []),
    `SocketBindDeny=tcp:${manifest.daemonPort}`,
    '',
  ].join('\n');

/**
 * A drop-in on a CI slot user's `user-<uid>.slice`: rootless Docker runs
 * there, outside the slot unit, so it needs the same limits and blocks.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The drop-in
 */
export const renderCiUserSliceDropIn = manifest => {
  const github = githubInstall(manifest);

  return [
    '[Slice]',
    `MemoryMax=${github.memoryMax}`,
    `CPUQuota=${github.cpuQuota}`,
    METADATA_DENY,
    `SocketBindDeny=tcp:${manifest.daemonPort}`,
    '',
  ].join('\n');
};

/**
 * The polkit rule of GitHub slots: the daemon may start, stop, reset and
 * resize exactly the installed `vespiary-ci@` units, and resize those slot
 * users' slices, where their rootless Docker runs; nothing else.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The rule
 */
export const renderCiPolkitRule = (manifest, vespiaryUser) => {
  const slots = githubInstall(manifest)
    .slots.map(slot => slot.n)
    .join('|');
  const uids = githubInstall(manifest)
    .slots.map(slot => slot.uid)
    .join('|');

  return `// Written by \`vespiary install runners --kind github\`. Lets ${vespiaryUser} start, stop, reset and
// resize the GitHub Actions slot units it installed, and resize those slot users' slices, nothing else.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units" || subject.user !== "${vespiaryUser}") {
    return polkit.Result.NOT_HANDLED;
  }
  var unit = action.lookup("unit") || "";
  var verb = action.lookup("verb") || "";
  if (/^${CI_UNIT}@(${slots})\\.service$/.test(unit) &&
    ["start", "stop", "reset-failed", "set-property"].indexOf(verb) >= 0) {
    return polkit.Result.YES;
  }
  if (/^user-(${uids})\\.slice$/.test(unit) && verb === "set-property") {
    return polkit.Result.YES;
  }
  return polkit.Result.NOT_HANDLED;
});
`;
};
