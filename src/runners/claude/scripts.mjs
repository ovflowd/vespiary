import { join } from 'node:path';

import { SLOT_USER_PREFIX } from '../constants.mjs';
import { CREDENTIAL_FUNCTIONS, FLAG_READER } from '../credential-shell.mjs';
import { orchestratorOf, runnerLayout } from '../manifest.mjs';

/** @import { RunnerManifest } from '../types.d.ts' */

/**
 * Where root puts the orchestrator's secret and each slot's work order for
 * their users: a directory only root writes, each file readable by its
 * user only.
 */
export const RUNNER_CREDENTIALS_DIR = '/run/vespiary-runners';

/** The largest secret or work order root accepts: both are a few kB. */
export const CREDENTIAL_MAX_BYTES = 65_536;

/**
 * The orchestrator's copy of its kind's environment secret.
 *
 * @param {string} kind - The runner kind, or `%i` in a unit
 * @returns {string} The file
 */
export const orchestratorSecretFile = kind =>
  join(RUNNER_CREDENTIALS_DIR, `${kind}.secret`);

/**
 * A slot's copy of its work order.
 *
 * @param {number | string} n - The slot, or `%i` in a unit
 * @returns {string} The file
 */
export const slotOrderFile = n =>
  join(RUNNER_CREDENTIALS_DIR, `slot-${n}.order`);

/**
 * The common part of `runner-credential`: arguments, the root-only spool
 * and output directories, and the checks every credential passes
 * (`CREDENTIAL_FUNCTIONS`). The writers are named at install, not read
 * from the directories.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The lines
 */
const credentialHead = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# runner-credential slot <n> | orchestrator <kind>: ExecStartPre=+ of the runner units, as root. Written by
# \`vespiary install runners\`.
set -euo pipefail
what=\${1:?what}
id=\${2:?id}
subject="$what $id credential"
out=${RUNNER_CREDENTIALS_DIR}
spool=${layout.root}/spool
max=${CREDENTIAL_MAX_BYTES}
held=
umask 077
install -d -m 0700 -o root -g root -- "$spool"
install -d -m 0711 -o root -g root -- "$out"
${CREDENTIAL_FUNCTIONS}`;
};

/**
 * Where a credential goes and the root-only directory root works in, both
 * cleared first, so a refusal leaves neither.
 *
 * @param {string} target - The copy for the unit's user
 * @param {string} held - Root's directory in the spool
 * @returns {string} The lines
 */
const startCase = (target, held) => `    target=${target}
    held=${held}
    rm -rf -- "$held" "$target"
    install -d -m 0700 -o root -g root -- "$held"
`;

/**
 * The work order the orchestrator user copied for a slot. It is single-use,
 * so root takes it into its spool (`take`), as GitHub slots' start files,
 * and accepts only a regular, single-link 0600 file of the orchestrator
 * user's.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The case
 */
const slotCase = manifest => {
  const layout = runnerLayout(manifest);
  const orchestrator = orchestratorOf(manifest).user;

  return `  slot)
    [[ $id =~ ^[0-9]+$ ]] || exit 2
    user=${SLOT_USER_PREFIX}$id
    writer=$(id -u -- ${orchestrator})
${startCase('$out/slot-$id.order', '$spool/slot-$id')}    enter ${layout.ordersDir}
    take "$id.jwt"
    hand "$target"
    ;;
`;
};

/**
 * The environment secret the daemon wrote. The orchestrator restarts on its
 * own and needs it each time, and deleting it revokes it, so it stays the
 * daemon's: root reads it as the daemon (`fetch`) and hands on what it
 * read.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The case
 */
const orchestratorCase = (manifest, vespiaryUser) => {
  const layout = runnerLayout(manifest);
  const orchestrator = orchestratorOf(manifest).user;

  return `  orchestrator)
    [[ $id =~ ^[a-z][a-z0-9-]{0,31}$ ]] || exit 2
    user=${orchestrator}
    writer=$(id -u -- ${vespiaryUser})
${startCase('$out/$id.secret', '$spool/orchestrator-$id')}    enter ${layout.secretsDir}/"$id"
    fetch environment-secret
    hand "$target"
    ;;
`;
};

/**
 * Runs as root first (ExecStartPre=+) and hands a unit's user the one
 * credential it needs, never through a path its writer could swap: a
 * slot's work order (`slot <n>`) or the orchestrator's environment secret
 * (`orchestrator <kind>`). The user gets a 0400 copy in a directory only
 * root writes. This replaces `LoadCredential=`, which systemd reads as root
 * following links, and an `EnvironmentFile=` the daemon writes, which
 * systemd also hands to the units' root commands.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {string} vespiaryUser - The daemon's user
 * @returns {string} The script
 */
export const renderRunnerCredential = (manifest, vespiaryUser) =>
  `${credentialHead(manifest)}case $what in
${slotCase(manifest)}${orchestratorCase(manifest, vespiaryUser)}  *)
    exit 2
    ;;
esac
`;

/**
 * Runs as the unit's user (ExecStart=) and starts the vendor binary with
 * the credential root handed over and the flags the daemon wrote, read
 * word by word (`FLAG_READER`).
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {string} The script
 */
export const renderRunnerRun = manifest => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# runner-run slot <n> | orchestrator <kind>: ExecStart= of the runner units, as their user. Written by
# \`vespiary install runners\`.
set -euo pipefail
what=\${1:?what}
id=\${2:?id}
case $what in
  slot)
    [[ $id =~ ^[0-9]+$ ]] || exit 2
    file=${layout.root}/config/slot-$id/runner.env
    var=RUNNER_ARGS
    set -- ${layout.binary} self-hosted-runner --environment-secret-file ${RUNNER_CREDENTIALS_DIR}/slot-"$id".order
    ;;
  orchestrator)
    [[ $id =~ ^[a-z][a-z0-9-]{0,31}$ ]] || exit 2
    file=${layout.orchestratorDir}/"$id".env
    var=ORCHESTRATOR_ARGS
    set -- ${layout.binDir}/"$id" self-hosted-runner orchestrator --environment-secret-file ${RUNNER_CREDENTIALS_DIR}/"$id".secret
    ;;
  *)
    exit 2
    ;;
esac
${FLAG_READER}`;
};
