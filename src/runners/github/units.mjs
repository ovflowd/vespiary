import { invalid } from '#core/errors.mjs';

import { RUNNERS_SLICE } from '../constants.mjs';
import { CREDENTIAL_FUNCTIONS } from '../credential-shell.mjs';
import { runnerLayout } from '../manifest.mjs';
import { DOCS, METADATA_DENY } from '../units.mjs';
import { CI_UNIT, CI_USER_PREFIX } from './constants.mjs';

/** @import { RunnerManifest } from '../types.d.ts' */

/**
 * Where root puts a slot start's JIT config or registration for the slot
 * user: a directory only root writes, one file per slot that only its user
 * reads. A JIT config is `N.start`, which the listener reads; a persistent
 * runner's registration is `N.register`, which root deletes once
 * `slot-prepare` registered the runner and before the listener, and so any
 * job, starts.
 */
export const CI_START_DIR = '/run/vespiary-ci';

/**
 * The GitHub part of an install, or an error when there is none.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {NonNullable<RunnerManifest['github']>} The GitHub part
 */
export const githubInstall = manifest => {
  if (!manifest.github) {
    throw invalid('this install has no GitHub Actions slots');
  }

  return manifest.github;
};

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

/** The largest start file root accepts: a JIT config is a few kilobytes. */
export const CI_START_MAX_BYTES = 65_536;

/**
 * Runs as root first (ExecStartPre=+): moves the daemon's start file out of
 * the daemon's directory into a root-only spool (`take`), so the daemon can
 * no longer swap it, and accepts it only as a regular file with one link,
 * owned by the daemon, mode 0600 and small. A link the daemon planted is
 * moved as a link and refused, never followed. The daemon is named here at
 * install, not read from its directory, and root works inside that
 * directory once it checked it, so a directory swapped for a link to
 * someone else's is refused. The slot user then gets a 0400 copy of at
 * most the size checked, in a directory only root writes: `N.register` for
 * a persistent registration, which the unit deletes after `slot-prepare`,
 * and `N.start` for a JIT config. The checks are the Claude and Codex
 * scripts' (`CREDENTIAL_FUNCTIONS`).
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The script
 */
export const renderSlotCredential = (manifest, vespiaryUser) => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# slot-credential <slot>: ExecStartPre=+ of ${CI_UNIT}@.service, as root. Written by \`vespiary install runners\`.
set -euo pipefail
n=\${1:?slot}
[[ $n =~ ^[0-9]+$ ]] || exit 2
subject="slot $n start file"
user=${CI_USER_PREFIX}$n
writer=$(id -u -- ${vespiaryUser})
max=${CI_START_MAX_BYTES}
spool=${layout.ciDir}/spool
out=${CI_START_DIR}
held=$spool/$n
umask 077
install -d -m 0700 -o root -g root -- "$spool"
install -d -m 0711 -o root -g root -- "$out"
rm -rf -- "$held" "$out/$n.start" "$out/$n.register"
install -d -m 0700 -o root -g root -- "$held"
${CREDENTIAL_FUNCTIONS}enter ${manifest.vespiaryHome}/runners/github
take "slot-$n.env"
# A registration token lives only until slot-prepare used it: the unit deletes N.register before the listener.
if grep -qx -- 'VESPIARY_CI_PERSISTENT=1' "$held/copy"; then
  hand "$out/$n.register"
else
  hand "$out/$n.start"
fi
`;
};

/**
 * Runs as the slot user before the runner: a fresh copy of the verified
 * runner from the daemon's cache, an empty tool cache, and for a
 * persistent runner, its registration from the inputs in `N.register`,
 * which root deletes right after.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The script
 */
export const renderSlotPrepare = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# slot-prepare <slot>: ExecStartPre= of ${CI_UNIT}@.service, as the slot user. Written by \`vespiary install runners\`.
set -euo pipefail
n=\${1:?slot}
[[ $n =~ ^[0-9]+$ ]] || exit 2
ci=${layout.ciDir}
version=$(cat -- "$ci/cache/current")
if [[ ! $version =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || [ ! -x "$ci/cache/$version/bin/Runner.Listener" ]; then
  echo "no verified runner in the cache yet" >&2
  exit 1
fi
slot=$ci/slots/$n
find "$slot" -mindepth 1 -maxdepth 1 -exec rm -rf --one-file-system -- {} +
find "$ci/events/$n" -mindepth 1 -delete 2>/dev/null || true
mkdir -m 0700 -- "$slot/runner" "$slot/tools"
cp -a --reflink=auto -- "$ci/cache/$version/." "$slot/runner/"
register=\${VESPIARY_CI_REGISTER:?}
[ -f "$register" ] || exit 0
inputs=()
persistent=0
# Whole lines split on the first '=': read with IFS='=' drops a value's single trailing '=', base64 padding.
while IFS= read -r line || [ -n "$line" ]; do
  key=\${line%%=*}
  value=\${line#*=}
  case $key in
    VESPIARY_CI_PERSISTENT) [ "$value" = 1 ] && persistent=1 ;;
    ACTIONS_RUNNER_INPUT_URL | ACTIONS_RUNNER_INPUT_TOKEN | ACTIONS_RUNNER_INPUT_NAME | \
      ACTIONS_RUNNER_INPUT_LABELS | ACTIONS_RUNNER_INPUT_RUNNERGROUP | ACTIONS_RUNNER_INPUT_WORK)
      inputs+=("$key=$value")
      ;;
  esac
done <"$register"
if [ "$persistent" = 1 ]; then
  # URL, token, name, labels, group and work folder go to config.sh as ACTIONS_RUNNER_INPUT_* variables, never as
  # arguments, and only to it: the listener starts without the token. export is a builtin, so unlike env(1) the
  # values never reach any process's argv.
  cd -- "$slot/runner"
  (
    for kv in "\${inputs[@]}"; do
      export "$kv"
    done
    exec ./config.sh --unattended --replace --disableupdate
  )
fi
`;
};

/**
 * The runner itself, as the slot user: a JIT runner gets its config from
 * the start's credential as `ACTIONS_RUNNER_INPUT_JITCONFIG`, never in
 * argv, and nothing else from it. A persistent runner has no start file:
 * its registration was in `N.register`, deleted before this runs.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The script
 */
export const renderSlotRun = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# slot-run <slot>: ExecStart= of ${CI_UNIT}@.service, as the slot user. Written by \`vespiary install runners\`.
set -euo pipefail
n=\${1:?slot}
[[ $n =~ ^[0-9]+$ ]] || exit 2
start=\${VESPIARY_CI_START:?}
unset VESPIARY_CI_START VESPIARY_CI_REGISTER
if [ -f "$start" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    # Split on the first '=' only: the config is base64 and may end in '='.
    if [ "\${line%%=*}" = ACTIONS_RUNNER_INPUT_JITCONFIG ]; then
      export ACTIONS_RUNNER_INPUT_JITCONFIG="\${line#*=}"
    fi
  done <"$start"
fi
exec ${layout.ciDir}/slots/"$n"/runner/bin/Runner.Listener run
`;
};

/**
 * The cleanup's last step with rootless Docker: the user manager, and with
 * it the slot's dockerd, starts again for the next job. Linger starts it
 * only at boot.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The lines, or nothing without rootless Docker
 */
const restartUserManager = manifest =>
  githubInstall(manifest).docker === 'rootless'
    ? `# Its rootless dockerd, for the next job: linger starts the manager only at boot.
systemctl start "user@$uid.service" >/dev/null 2>&1 || failed+=(user-manager)
`
    : '';

/**
 * Runs as root after every job (ExecStopPost=+): ends everything of the
 * slot user, removes its containers, volumes, networks and images, its
 * crontab and temporary files, and empties its runner, work folder, tool
 * cache and home. Deletes inside the slot's own directories run as the slot
 * user, so a link cannot point them at anyone else's files. With rootless
 * Docker it starts the user manager again, which linger starts only at
 * boot. Any failure is recorded, and the daemon takes the slot out of
 * service.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The script
 */
export const renderSlotCleanup = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# slot-cleanup <slot>: ExecStopPost=+ of ${CI_UNIT}@.service, as root. Written by \`vespiary install runners\`.
set -uo pipefail
n=\${1:?slot}
[[ $n =~ ^[0-9]+$ ]] || exit 2
user=${CI_USER_PREFIX}$n
uid=$(id -u -- "$user") || exit 2
ci=${layout.ciDir}
home=$ci/home/$n
state=$ci/state/$n
failed=()
# The start file: single-use, but nobody needs it after the start.
rm -rf -- "${CI_START_DIR}/$n.start" "${CI_START_DIR}/$n.register" "$ci/spool/$n" || failed+=(start)
mark() {
  printf '%s %s %s\\n' "$1" "$(date +%s)" "\${2:-}" >"$state.tmp" && mv -f -- "$state.tmp" "$state"
}
# Containers, volumes, networks and images of this slot's own rootless dockerd: nobody else's.
sock=/run/user/$uid/docker.sock
if [ -S "$sock" ]; then
  timeout 300 runuser -u "$user" -- env DOCKER_HOST="unix://$sock" docker system prune --all --force --volumes \\
    >/dev/null 2>&1 || failed+=(docker)
fi
systemctl stop "user@$uid.service" >/dev/null 2>&1 || true
pkill -KILL -u "$uid" >/dev/null 2>&1 || true
for _ in 1 2 3 4 5; do
  pgrep -u "$uid" >/dev/null 2>&1 || break
  sleep 1
done
pgrep -u "$uid" >/dev/null 2>&1 && failed+=(processes)
crontab -r -u "$user" >/dev/null 2>&1 || true
# The hook drop box: a job can leave files the daemon cannot read or delete.
find "$ci/events/$n" -xdev -mindepth 1 -delete >/dev/null 2>&1 || failed+=(events)
find /tmp /var/tmp /dev/shm /dev/mqueue -xdev -user "$uid" -delete >/dev/null 2>&1 || true
owned_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u -- "$1")" = "$uid" ]
}
# The rootless image store belongs to the slot's subordinate ids, which the slot user cannot delete. Root removes
# it only through real directories the slot user owns; nothing of the slot user runs any more.
if owned_dir "$home" && owned_dir "$home/.local" && owned_dir "$home/.local/share" && owned_dir "$home/.local/share/docker"; then
  rm -rf --one-file-system -- "$home/.local/share/docker" || failed+=(docker-data)
fi
for dir in "$ci/slots/$n" "$home"; do
  setpriv --reuid="$uid" --regid="$uid" --clear-groups -- \\
    find "$dir" -mindepth 1 -maxdepth 1 -exec rm -rf --one-file-system -- {} + >/dev/null 2>&1
  [ -z "$(ls -A -- "$dir" 2>/dev/null)" ] || failed+=("$(basename -- "$(dirname -- "$dir")")")
done
if ! cp -rT -- "$ci/skel" "$home" || ! chown -R -h -- "$user:$user" "$home"; then
  failed+=(home)
fi
${restartUserManager(manifest)}if [ \${#failed[@]} -gt 0 ]; then
  mark failed "\${failed[*]}"
  exit 1
fi
mark ok
exit 0
`;
};

/**
 * A job hook (`ACTIONS_RUNNER_HOOK_JOB_STARTED` or `_COMPLETED`): writes
 * one small JSON file with the job's repository, workflow and run for the
 * daemon. It runs as the slot user with the job's environment, so the daemon
 * treats what it writes as untrusted. It never fails the job.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {'started' | 'completed'} phase - Which hook
 * @returns {string} The script
 */
export const renderJobHook = (manifest, phase) => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# job-${phase}: a GitHub Actions job hook of ${CI_UNIT}@.service, as the slot user. Written by \`vespiary install runners\`.
set -u
dir=\${VESPIARY_CI_EVENTS:-}
[[ $dir =~ ^${layout.ciDir}/events/[0-9]+$ ]] || exit 0
clean() {
  printf '%s' "\${1:-}" | tr -cd 'A-Za-z0-9._/ :()-' | cut -c1-200
}
umask 027
printf '{"phase":"${phase}","at":%s,"repo":"%s","workflow":"%s","runId":"%s","jobId":"%s","attempt":"%s"}\\n' \\
  "$(date +%s)" "$(clean "\${GITHUB_REPOSITORY:-}")" "$(clean "\${GITHUB_WORKFLOW:-}")" "$(clean "\${GITHUB_RUN_ID:-}")" \\
  "$(clean "\${GITHUB_JOB:-}")" "$(clean "\${GITHUB_RUN_ATTEMPT:-}")" >"$dir/$(date +%s%N)-${phase}.json" 2>/dev/null || true
exit 0
`;
};

/**
 * Checks one value for a systemd environment file: no newlines, quotes,
 * `$` or backslashes, which the file would read as syntax.
 *
 * @param {string} value - The value
 * @returns {string} The value
 */
const envValue = value => {
  if (!/^(?:[\w./:@%+=,-]+(?: [\w./:@%+=,-]+)*)?$/.test(value)) {
    throw invalid('a GitHub runner setting is not a plain word');
  }

  return value;
};

/**
 * The environment file of one start of a GitHub slot. A JIT runner gets its
 * single-use config here, never in argv; a persistent one gets the inputs
 * of `config.sh`, its registration token included.
 *
 * @param {{ jitConfig?: string, persistent?: { url: string, token: string,
 * name: string, labels: string[], group: string, workFolder: string } }}
 * input - What this start needs
 * @returns {string} The file
 */
export const renderCiEnv = input => {
  if (input.jitConfig) {
    return `ACTIONS_RUNNER_INPUT_JITCONFIG=${envValue(input.jitConfig)}\n`;
  }

  const persistent = input.persistent;

  if (!persistent) {
    throw invalid('a GitHub slot start needs a JIT config or a registration');
  }

  return [
    'VESPIARY_CI_PERSISTENT=1',
    `ACTIONS_RUNNER_INPUT_URL=${envValue(persistent.url)}`,
    `ACTIONS_RUNNER_INPUT_TOKEN=${envValue(persistent.token)}`,
    `ACTIONS_RUNNER_INPUT_NAME=${envValue(persistent.name)}`,
    `ACTIONS_RUNNER_INPUT_LABELS=${envValue(persistent.labels.join(','))}`,
    `ACTIONS_RUNNER_INPUT_RUNNERGROUP=${envValue(persistent.group)}`,
    `ACTIONS_RUNNER_INPUT_WORK=${envValue(persistent.workFolder)}`,
    '',
  ].join('\n');
};
