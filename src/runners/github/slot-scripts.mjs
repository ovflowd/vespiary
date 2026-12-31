import { invalid } from '#core/errors.mjs';
import { CREDENTIAL_FUNCTIONS } from '#runners/credential-shell.mjs';
import { CI_UNIT, CI_USER_PREFIX } from '#runners/github/constants.mjs';
import { runnerLayout } from '#runners/manifest.mjs';
import { SLOT_DIRS_SHELL } from '#runners/slot-shell.mjs';

/** @import { RunnerManifest } from '#runners/types.d.ts' */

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

/** The largest start file root accepts: a JIT config is a few kilobytes. */
const CI_START_MAX_BYTES = 65_536;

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
# Without the daemon's own marker in it, which its umask can keep slot users from reading.
find "$ci/cache/$version" -mindepth 1 -maxdepth 1 ! -name .vespiary-sha256 \\
  -exec cp -a --reflink=auto -t "$slot/runner" -- {} +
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
 * crontab and temporary files, and makes the directory of its runner, work
 * folder and tool cache and its home anew. Root works in the slot's own
 * directories as the slot's user (`SLOT_DIRS_SHELL`), so a link cannot
 * point it at anyone else's files. With rootless Docker it starts the user
 * manager again, which linger starts only at boot. Any failure is recorded,
 * and the daemon takes the slot out of service.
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
gid=$(id -g -- "$user") || exit 2
ci=${layout.ciDir}
home=$ci/home/$n
state=$ci/state/$n
failed=()
# The start file: single-use, but nobody needs it after the start.
rm -rf -- "${CI_START_DIR}/$n.start" "${CI_START_DIR}/$n.register" "$ci/spool/$n" || failed+=(start)
# The daemon reads the record through the state directory's group, and this
# runs under the unit's UMask=0077.
mark() {
  printf '%s %s %s\\n' "$1" "$(date +%s)" "\${2:-}" >"$state.tmp" &&
    chgrp --reference="$ci/state" -- "$state.tmp" && chmod 0640 -- "$state.tmp" &&
    mv -f -- "$state.tmp" "$state"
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
${SLOT_DIRS_SHELL}for dir in "$ci/slots/$n" "$home"; do
  if ! rm -rf -- "$dir" || ! install -d -o "$user" -g "$user" -m 0700 -- "$dir"; then
    failed+=("$(basename -- "$(dirname -- "$dir")")")
  fi
done
fill_home "$ci/skel" "$home" || failed+=(home)
${restartUserManager(manifest)}if [ \${#failed[@]} -gt 0 ]; then
  mark failed "\${failed[*]}"
  exit 1
fi
mark ok
exit 0
`;
};
