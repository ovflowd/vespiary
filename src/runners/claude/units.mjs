import { METADATA_DENY } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';

import {
  GITHUB_WEB,
  ORCHESTRATOR_UNIT,
  RUNNERS_SLICE,
  SLOT_UNIT,
  SLOT_USER_PREFIX,
} from '../constants.mjs';
import { orchestratorOf, runnerLayout } from '../manifest.mjs';
import { SLOT_DIRS_SHELL } from '../slot-shell.mjs';
import { orchestratorSecretFile, RUNNER_CREDENTIALS_DIR } from './scripts.mjs';

/** @import { InstallOptions, RunnerManifest } from '../types.d.ts' */

export const DOCS = `${GITHUB_WEB}/ovflowd/vespiary/blob/main/docs/runners.md`;

/** The group every slot user is in, for the global rootless Docker unit. */
export const SLOTS_GROUP = 'vespiary-runners';

/** The global user unit that runs each slot user's rootless dockerd. */
export const DOCKERD_USER_UNIT = 'vespiary-dockerd.service';

export { METADATA_DENY };

/**
 * Lines shared by every runner unit: no privileges, a private /tmp, and none
 * of the daemon's sockets.
 *
 * @param {Pick<RunnerManifest, 'vespiaryHome'>} manifest - The install
 * @returns {string[]} The lines
 */
export const hardening = manifest => [
  'NoNewPrivileges=yes',
  'PrivateTmp=yes',
  'ProtectKernelModules=yes',
  'ProtectControlGroups=yes',
  'LockPersonality=yes',
  `InaccessiblePaths=-${manifest.vespiaryHome} -/run/vespiary-agent -/run/vespiary-signer -/run/postgresql -/etc/vespiary/bootstrap.yaml`,
];

/**
 * `vespiary-runner-orchestrator@.service`, one per runner kind: the vendor
 * orchestrator, the only process that holds the environment secret. Root
 * hands it the secret (`runner-credential`); its flags come from the
 * daemon's file through `runner-run`, so nothing the daemon writes reaches
 * a root command.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The unit
 */
export const renderOrchestratorUnit = manifest => {
  const layout = runnerLayout(manifest);

  return [
    '# The vendor orchestrator of a remote runner kind (%i). It alone holds the environment secret, which root checks and',
    '# copies for it; for each queued session it runs the spawn-runner hook, which starts one slot with a single-use work',
    '# order. Rendered by `vespiary install runners`. No dependency on vespiary.service: restarting the daemon never',
    '# touches runners.',
    '',
    '[Unit]',
    'Description=Vespiary remote runner orchestrator (%i)',
    `Documentation=${DOCS}`,
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=15min',
    'StartLimitBurst=10',
    '',
    '[Service]',
    'Type=simple',
    `Slice=${RUNNERS_SLICE}`,
    `User=${orchestratorOf(manifest).user}`,
    `Group=${orchestratorOf(manifest).user}`,
    // Not LoadCredential: systemd reads its source as root, following links,
    // from a directory the daemon writes. Not EnvironmentFile: systemd hands
    // it to root's commands too.
    `ExecStartPre=+${layout.binDir}/runner-credential orchestrator %i`,
    `ExecStart=${layout.binDir}/runner-run orchestrator %i`,
    `ExecStopPost=+/bin/rm -f -- ${orchestratorSecretFile('%i')}`,
    `StandardOutput=append:${layout.logsDir}/orchestrator-%i.log`,
    'StandardError=inherit',
    'Restart=always',
    'RestartSec=5',
    // Only the orchestrator gets the first SIGTERM; its hooks get the drain.
    'KillMode=mixed',
    'TimeoutStopSec=10min',
    'ProtectSystem=strict',
    // The Coder VM keeps runners under /home, which this would hide.
    ...(layout.root.startsWith('/home/') ? [] : ['ProtectHome=yes']),
    `ReadWritePaths=${layout.ordersDir}`,
    METADATA_DENY,
    ...hardening(manifest),
    '',
  ].join('\n');
};

/**
 * `vespiary-runner@.service`: one slot, one session. Started by the hook with
 * a work order, never restarted: the order is spent once redeemed. Root
 * moves the order out of the orchestrator user's reach and hands the slot
 * user a copy (`runner-credential`); the daemon's flags come through
 * `runner-run`, never as an environment file root's commands would get.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {Pick<InstallOptions, 'memoryMax' | 'cpuQuota'>} limits - Per slot
 * @returns {string} The unit
 */
export const renderSlotUnit = (manifest, limits) => {
  const layout = runnerLayout(manifest);

  return [
    '# One remote runner slot (%i) as its own user: one claude.ai session, then the slot is reset. Started by the',
    '# spawn-runner hook with a single-use work order, which root checks and copies for the slot user, so the session',
    '# never holds the environment secret. Rendered by `vespiary install runners`.',
    '',
    '[Unit]',
    'Description=Vespiary remote runner slot %i',
    `Documentation=${DOCS}`,
    'After=network-online.target',
    '',
    '[Service]',
    // The start succeeds only once the runner was executed, so the hook
    // sees the slot busy from then on.
    'Type=exec',
    `Slice=${RUNNERS_SLICE}`,
    `User=${SLOT_USER_PREFIX}%i`,
    `Group=${SLOT_USER_PREFIX}%i`,
    `Environment=SELF_HOSTED_RUNNER_HOST_CONFIG_DIR=${layout.root}/config/slot-%i`,
    `Environment=HOME=${layout.root}/home/%i`,
    'Environment=DISABLE_AUTOUPDATER=1',
    `ExecStartPre=+${layout.resetScript} %i pre`,
    `ExecStartPre=+${layout.binDir}/runner-credential slot %i`,
    `ExecStart=${layout.binDir}/runner-run slot %i`,
    `ExecStopPost=+${layout.resetScript} %i post`,
    `StandardOutput=append:${layout.logsDir}/slot-%i.log`,
    'StandardError=inherit',
    'Restart=no',
    'KillMode=mixed',
    'TimeoutStopSec=5min',
    `MemoryMax=${limits.memoryMax}`,
    `CPUQuota=${limits.cpuQuota}`,
    'TasksMax=4096',
    METADATA_DENY,
    `InaccessiblePaths=-${layout.ordersDir} -${layout.orchestratorDir}`,
    ...hardening(manifest),
    '',
  ].join('\n');
};

/**
 * A slot's drop-in: its rootless Docker (`%U` would name the service
 * manager's uid, not the slot user's), and its own health port may be
 * bound, the daemon's and the other runners' may not, so a session cannot
 * impersonate them.
 *
 * @param {RunnerManifest['slots'][number]} slot - The slot
 * @param {{ portRange: string, daemonPort: number }} ports - The ports
 * no session may bind
 * @returns {string} The drop-in
 */
export const renderSlotDropIn = (slot, ports) =>
  [
    '[Service]',
    `Environment=XDG_RUNTIME_DIR=/run/user/${slot.uid}`,
    `Environment=DOCKER_HOST=unix:///run/user/${slot.uid}/docker.sock`,
    `SocketBindAllow=tcp:${slot.healthPort}`,
    `SocketBindDeny=tcp:${ports.portRange}`,
    `SocketBindDeny=tcp:${ports.daemonPort}`,
    '',
  ].join('\n');

/**
 * A drop-in on a slot user's `user-<uid>.slice`: rootless containers run
 * there, outside the slot unit, so they need the same limits.
 *
 * @param {Pick<InstallOptions, 'memoryMax' | 'cpuQuota'>} limits - Per slot
 * @param {{ portRange: string, daemonPort: number }} ports - The ports no
 * container may bind
 * @returns {string} The drop-in
 */
export const renderUserSliceDropIn = (limits, ports) =>
  [
    '[Slice]',
    `MemoryMax=${limits.memoryMax}`,
    `CPUQuota=${limits.cpuQuota}`,
    METADATA_DENY,
    `SocketBindDeny=tcp:${ports.portRange}`,
    `SocketBindDeny=tcp:${ports.daemonPort}`,
    '',
  ].join('\n');

/**
 * `vespiary-runners.slice`, below jobs and the daemon in CPU weight.
 *
 * @returns {string} The slice
 */
export const renderSlice = () =>
  [
    '[Unit]',
    'Description=Vespiary remote runners',
    '',
    '[Slice]',
    'CPUWeight=50',
    '',
  ].join('\n');

/**
 * The global user unit that runs a rootless dockerd for each slot user. It is
 * root-owned, so a session cannot change what starts at its user's next
 * login. Claude and GitHub slots each have their own unit and group, so
 * neither kind's users join the other's group.
 *
 * @param {string} [group] - The group whose users it starts for
 * @returns {string} The unit
 */
export const renderDockerdUserUnit = (group = SLOTS_GROUP) =>
  [
    '[Unit]',
    'Description=Rootless Docker for a Vespiary runner slot',
    `ConditionGroup=${group}`,
    '',
    '[Service]',
    'Environment=PATH=/usr/bin:/sbin:/usr/sbin:/bin',
    'ExecStart=/usr/bin/dockerd-rootless.sh',
    'Restart=on-failure',
    'Delegate=yes',
    'Type=notify',
    'NotifyAccess=all',
    'KillMode=mixed',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');

/**
 * The polkit rule: the daemon may start, stop and restart the orchestrators
 * and stop the slots; the orchestrator user may only start and reset slots.
 * Both only on the units this install created.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The rule
 */
export const renderPolkitRule = (manifest, vespiaryUser) => {
  const slots = manifest.slots.map(slot => slot.n).join('|');
  const kinds = manifest.kinds.join('|');

  return `// Written by \`vespiary install runners\`. Lets ${vespiaryUser} manage the runner orchestrators and stop slots,
// and ${orchestratorOf(manifest).user} start slots, on the installed units only.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units") {
    return polkit.Result.NOT_HANDLED;
  }
  var unit = action.lookup("unit") || "";
  var verb = action.lookup("verb") || "";
  var orchestrator = /^${ORCHESTRATOR_UNIT}@(${kinds})\\.service$/.test(unit);
  var slot = /^${SLOT_UNIT}@(${slots})\\.service$/.test(unit);
  if (subject.user === "${vespiaryUser}") {
    if (orchestrator && ["start", "stop", "restart", "reset-failed"].indexOf(verb) >= 0) {
      return polkit.Result.YES;
    }
    if (slot && ["stop", "reset-failed"].indexOf(verb) >= 0) {
      return polkit.Result.YES;
    }
  }
  if (subject.user === "${orchestratorOf(manifest).user}" && slot && ["start", "reset-failed"].indexOf(verb) >= 0) {
    return polkit.Result.YES;
  }
  return polkit.Result.NOT_HANDLED;
});
`;
};

/**
 * The spawn-runner hook the vendor orchestrator runs once per queued
 * session: it copies the work order for a free slot and starts that slot,
 * then returns. Exit 1 retries later, as the vendor's contract says.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The script
 */
export const renderSpawnHook = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# spawn-runner: run by the vendor orchestrator as ${orchestratorOf(manifest).user}, once per queued session, with the
# work order in $CLAUDE_RUNNER_WORK_ORDER_FILE (deleted when this exits). Picks a free enabled slot, hands it the
# order and starts it. Exit codes: 0 submitted, 1 retry later, 2 never retry. Written by \`vespiary install runners\`.
set -euo pipefail
trap 'exit 1' ERR
orders=${layout.ordersDir}
slots_file=${layout.slotsFile}
order_file=\${CLAUDE_RUNNER_WORK_ORDER_FILE:?}
order_id=\${CLAUDE_RUNNER_ORDER_ID:?}
if [[ ! $order_id =~ ^[A-Za-z0-9._-]{1,200}$ ]]; then
  echo "unexpected order id" >&2
  exit 2
fi
umask 077
exec 9>"$orders/.lock"
flock -w 20 9
# The same order again: its slot is still starting or serving it.
for marker in "$orders"/*.order; do
  [ -e "$marker" ] || continue
  if [ "$(cat -- "$marker")" = "$order_id" ]; then
    n=$(basename -- "$marker" .order)
    state=$(systemctl show --property=ActiveState --value -- "${SLOT_UNIT}@$n.service")
    if [ "$state" = active ] || [ "$state" = activating ]; then
      exit 0
    fi
  fi
done
[ -r "$slots_file" ] || { echo "user-message: runners on this host are paused" >&2; exit 1; }
while read -r n; do
  [[ $n =~ ^[0-9]+$ ]] || continue
  unit="${SLOT_UNIT}@$n.service"
  # A slot handed an order is busy until PID 1 has loaded it: after start --no-block it can still look inactive
  # while its start job waits, and its order would be overwritten. The reset after a session clears both.
  [ -e "$orders/$n.jwt" ] && continue
  [ -z "$(systemctl show --property=Job --value -- "$unit")" ] || continue
  state=$(systemctl show --property=ActiveState --value -- "$unit")
  if [ "$state" = failed ]; then
    systemctl reset-failed -- "$unit"
  elif [ "$state" != inactive ]; then
    continue
  fi
  # 0600 whatever the vendor's file is: root accepts a work order of that mode only.
  install -m 0600 -T -- "$order_file" "$orders/$n.jwt"
  printf '%s\\n' "$order_id" >"$orders/$n.order"
  systemctl start --no-block -- "$unit"
  exit 0
done <"$slots_file"
echo "user-message: every runner slot on this host is busy; the session starts once one is free" >&2
exit 1
`;
};

/**
 * The reset script's lines that read whether the daemon keeps a slot's
 * images: its `reset.env` (KEEP_IMAGES=0 or 1, nothing else is read), read
 * as the daemon without following a link or waiting on a FIFO, so it can
 * point root at nothing it could not read itself.
 *
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The lines, which set `keep_images`
 */
const readKeepImages = vespiaryUser => `keep_images=0
reset_env=$(setpriv --reuid="$(id -u -- ${vespiaryUser})" --regid="$(id -g -- ${vespiaryUser})" --clear-groups \
  --no-new-privs -- dd if="$root/config/slot-$n/reset.env" iflag=nofollow,nonblock,count_bytes count=64 status=none \
  2>/dev/null) || reset_env=
[ "$reset_env" = KEEP_IMAGES=1 ] && keep_images=1
`;

/**
 * The script that runs as root before and after each slot session: it ends
 * everything the session left running, removes its containers, files,
 * crontab and MCP token, and resets the home from a root-owned skeleton.
 * One slot serves different people in turn; this is what separates them.
 * It reads the daemon's `reset.env` as the daemon, never through a link or
 * a FIFO, as root's credential scripts do, and works in the slot's own
 * directories as the slot's user (`SLOT_DIRS_SHELL`).
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The script
 */
export const renderResetScript = (manifest, vespiaryUser) => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# session-reset <slot> pre|post: runs as root (ExecStartPre=+ and ExecStopPost=+ of ${SLOT_UNIT}@.service).
# Written by \`vespiary install runners\`.
set -uo pipefail
n=\${1:?slot}
phase=\${2:?phase}
[[ $n =~ ^[0-9]+$ ]] || exit 2
[[ $phase =~ ^(pre|post)$ ]] || exit 2
user=${SLOT_USER_PREFIX}$n
uid=$(id -u -- "$user") || exit 2
gid=$(id -g -- "$user") || exit 2
root=${layout.root}
home=$root/home/$n
work=$root/work/$n
${readKeepImages(vespiaryUser)}sock=/run/user/$uid/docker.sock
if [ -S "$sock" ]; then
  prune=(system prune --force --volumes)
  [ "$keep_images" = 1 ] || prune+=(--all)
  timeout 300 runuser -u "$user" -- env DOCKER_HOST="unix://$sock" docker "\${prune[@]}" >/dev/null 2>&1 || true
fi
# Everything of the user, its rootless dockerd included; linger starts the manager again below.
systemctl stop "user@$uid.service" >/dev/null 2>&1 || true
pkill -KILL -u "$uid" >/dev/null 2>&1 || true
crontab -r -u "$user" >/dev/null 2>&1 || true
find /var/tmp /dev/shm /dev/mqueue -xdev -user "$uid" -delete >/dev/null 2>&1 || true
if [ "$phase" = post ]; then
  # The daemon writes the next session's MCP token while the slot is idle, so only the reset after a session
  # removes it, along with an order a failed start left behind.
  rm -f -- "$root/config/slot-$n/.claude.json" "${layout.ordersDir}/$n.jwt" "${layout.ordersDir}/$n.order" \
    "${RUNNER_CREDENTIALS_DIR}/slot-$n.order"
  # Root's own directory for the order, should runner-credential have stopped halfway.
  rm -rf -- "$root/spool/slot-$n"
fi
${SLOT_DIRS_SHELL}# The image store is kept only in real directories the slot user owns, never behind a link the session left.
owned_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u -- "$1")" = "$uid" ]
}
# Deletes everything in a directory but one name, and says whether nothing else is left.
keep_only() {
  "\${as_slot[@]}" find "$1" -mindepth 1 -maxdepth 1 ! -name "$2" -exec chmod -R u+rwX -- {} + -exec rm -rf -- {} + \
    >/dev/null 2>&1
  [ -z "$("\${as_slot[@]}" find "$1" -mindepth 1 -maxdepth 1 ! -name "$2" -print -quit 2>&1)" ]
}
if [ "$keep_images" = 1 ] && owned_dir "$home" && owned_dir "$home/.local" && owned_dir "$home/.local/share" &&
  owned_dir "$home/.local/share/docker" && keep_only "$home" .local && keep_only "$home/.local" share &&
  keep_only "$home/.local/share" docker; then
  rm -rf -- "$work"
else
  # The images are a cache: they go with whatever the slot user itself could not delete.
  rm -rf -- "$home" "$work"
fi
install -d -o "$user" -g "$user" -m 0700 -- "$home" "$work"
fill_home ${layout.skeleton} "$home"
systemctl start "user@$uid.service" >/dev/null 2>&1 || true
exit 0
`;
};

/**
 * The environment file of a kind's orchestrator, written by the daemon.
 *
 * @param {string[]} args - The orchestrator's flags
 * @returns {string} The file
 */
export const renderOrchestratorEnv = args =>
  `ORCHESTRATOR_ARGS=${args.map(quoteEnv).join(' ')}\n`;

/**
 * An environment file with one variable of flags, for `$VAR` in ExecStart.
 *
 * @param {string} variable - The variable
 * @param {string[]} args - The flags
 * @returns {string} The file
 */
export const renderArgsEnv = (variable, args) =>
  `${variable}=${args.map(quoteEnv).join(' ')}\n`;

/**
 * The environment file of one slot, written by the daemon. `runner-run`
 * reads only its flags; units installed before it load the whole file,
 * Docker variables included.
 *
 * @param {string[]} args - The runner's flags
 * @param {number} uid - The slot user's uid, for its rootless Docker
 * @returns {string} The file
 */
export const renderSlotEnv = (args, uid) =>
  [
    `RUNNER_ARGS=${args.map(quoteEnv).join(' ')}`,
    `XDG_RUNTIME_DIR=/run/user/${uid}`,
    `DOCKER_HOST=unix:///run/user/${uid}/docker.sock`,
    '',
  ].join('\n');

/**
 * Checks one flag for a systemd environment file. `$VAR` in ExecStart splits
 * on whitespace and the file gives quotes and `$` meaning, so only plain
 * words pass.
 *
 * @param {string} value - The value
 * @returns {string} The value
 */
const quoteEnv = value => {
  if (!/^[\w./:@%+=,-]+$/.test(value)) {
    throw invalid(`runner flag ${JSON.stringify(value)} is not a plain word`);
  }

  return value;
};
