import { minimalEnv } from '#core/process.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import {
  MANAGER_BINARIES,
  PACKAGE_MANAGERS,
  QUERY_TIMEOUT_MS,
  VESPIARY_IMAGE,
} from './constants.mjs';

/** @import { PackageManager, UpdateItem, UpdatesDeps, UpdateState } from './types.d.ts' */

const imageDigest = 'sha256:[0-9a-f]{64}';
const stockImage = shellQuote(
  `^${VESPIARY_IMAGE.replaceAll('.', '[.]')}(:[A-Za-z0-9_][A-Za-z0-9_.-]*)?(@${imageDigest})?$`
);
const rebuildImage = shellQuote(
  'For a custom image, update the checkout or base image, rebuild it with your existing tag (docker build, or docker compose build --pull for the build override), then run docker compose up -d with the same files. See docs/deployment/docker.md#upgrades.'
);
const manualPin = shellQuote(
  'Could not persist the release pin in the default .env. Set VESPIARY_IMAGE in the environment source your deployment uses and verify the image with docker compose config --images before pulling. See docs/deployment/docker.md#upgrades.'
);
// Let Compose resolve the environment settings before touching .env.
const envProbe =
  'services: { probe: { image: "probe:${COMPOSE_FILE:+configured}files-${COMPOSE_ENV_FILES:-}-${COMPOSE_DISABLE_ENV_FILE:-false}" } }';
const releaseProbe = 'services: { probe: { image: "${VESPIARY_IMAGE}" } }';

// Compose renders canonical JSON with two spaces per level. Match only a
// direct service under "services" and its own image and build fields.
const composeServiceImage = String.raw`/^  "services": \{$/ { services = 1 }
services && /^  \}/ { services = 0; target = 0 }
services && /^    "[^"]+": / { target = ($0 == "    \"" service "\": {") }
target && /^      "build": / { build = 1 }
target && /^      "image": "[^"]+",?$/ { image = $4 }
END {
  if (build || image == "") exit 1
  print image
}`;

// An unset in the update subshell would leave the parent shell's override active.
const checkShellImage = [
  'if [ "${VESPIARY_IMAGE+x}" = x ]; then',
  "  printf '%s\\n' 'Check the image pin in .env and run unset VESPIARY_IMAGE in your shell before retrying.' >&2",
  '  exit 1',
  'fi',
];

const persistComposePin = [
  'umask 077',
  'if [ ! -f .env ] || [ "$(tail -n 1 .env)" != "VESPIARY_IMAGE=$pin" ]; then',
  '  printf \'\\nVESPIARY_IMAGE=%s\\n\' "$pin" >> .env || persist_error',
  'fi',
  'saved_model=$("$@" config --format json) || persist_error',
  'matches_pin "$saved_model" || persist_error',
];

/**
 * Persist a release pin after checking the effective Compose deployment.
 *
 * @param {string} version - The image tag
 * @param {string} [file] - The Compose file to use for a cluster without COMPOSE_FILE
 * @returns {string} The command to run from the deployment directory
 */
export const composeUpdateCommand = (version, file) => {
  const image = shellQuote(`${VESPIARY_IMAGE}:${version}`);
  const services = file ? 'node-a node-b' : 'vespiary';
  return [
    '(',
    'set -e',
    `persist_error() { printf '%s\\n' ${manualPin} >&2; exit 1; }`,
    `files=$(printf '%s\\n' ${shellQuote(envProbe)} | docker compose -f - config --images) || persist_error`,
    'case "${files##*-}" in 0|f|F|false|False|FALSE) ;; *) persist_error ;; esac',
    'env_file=${files#*-}',
    'env_file=${env_file%-*}',
    'case "$env_file" in',
    '  "") ;;',
    '  *,*) persist_error ;;',
    '  *) [ "$env_file" -ef .env ] || persist_error ;;',
    'esac',
    'set -- docker compose',
    ...(file
      ? [
          `case "$files" in probe:files-*) set -- "$@" -f ${shellQuote(file)} ;; esac`,
        ]
      : []),
    `service_image() { awk -F '"' -v service="$1" ${shellQuote(composeServiceImage)}; }`,
    `custom_image() { printf '%s\\n' ${rebuildImage} >&2; exit 1; }`,
    'matches_pin() {',
    `  for service in ${services}; do`,
    '    selected=$(printf \'%s\\n\' "$1" | service_image "$service") || return 1',
    '    [ "$selected" = "$pin" ] || return 1',
    '  done',
    '}',
    `pin=${image}`,
    'digest_pinned=false',
    'current_model=$("$@" config --format json)',
    `for service in ${services}; do`,
    '  current=$(printf \'%s\\n\' "$current_model" | service_image "$service") || custom_image',
    `  printf '%s\\n' "$current" | grep -Eq ${stockImage} || custom_image`,
    '  case "$current" in *@*) digest_pinned=true ;; esac',
    'done',
    ...checkShellImage,
    'if "$digest_pinned"; then',
    `  release_model=$(printf '%s\\n' ${shellQuote(releaseProbe)} | VESPIARY_IMAGE="$pin" docker compose -f - config --resolve-image-digests --format json) || release_model=`,
    '  resolved=$(printf \'%s\\n\' "$release_model" | service_image probe) || resolved=',
    '  digest=${resolved#"$pin@"}',
    `  if [ "$digest" = "$resolved" ] || ! printf '%s\\n' "$digest" | grep -Eq ${shellQuote(`^${imageDigest}$`)}; then`,
    '    printf \'Could not resolve the release digest for %s.\\n\' "$pin" >&2',
    '    exit 1',
    '  fi',
    `  pin=${shellQuote(VESPIARY_IMAGE)}@"$digest"`,
    'fi',
    'proposed_model=$(VESPIARY_IMAGE="$pin" "$@" config --format json) || custom_image',
    'matches_pin "$proposed_model" || custom_image',
    ...persistComposePin,
    '"$@" pull',
    '"$@" stop',
    '"$@" up -d',
    ')',
  ].join('\n');
};

/**
 * Keep Helm's image pinning mode when reusing the deployed chart values.
 * @param {string} version - The image tag
 * @returns {string} The command to run against the installed Helm release
 */
const helmUpdateCommand = version =>
  [
    '(',
    'set -e',
    "release='<release>'",
    "chart='<chart>'",
    'values=$(helm get values "$release" --all --output json)',
    'digest=$(printf \'%s\\n\' "$values" | jq -r \'.image.digest // ""\')',
    `set -- --reuse-values --set-string ${shellQuote(`image.tag=${version}`)}`,
    'if [ -n "$digest" ]; then',
    '  repository=$(printf \'%s\\n\' "$values" | jq -er \'.image.repository | select(type == "string" and length > 0)\')',
    `  image="$repository":${shellQuote(version)}`,
    '  digest=$(docker buildx imagetools inspect --format \'{{.Manifest.Digest}}\' "$image") || digest=',
    `  if ! printf '%s\\n' "$digest" | grep -Eq ${shellQuote(`^${imageDigest}$`)}; then`,
    '    printf \'Could not resolve the release digest for %s.\\n\' "$image" >&2',
    '    exit 1',
    '  fi',
    '  set -- "$@" --set-string "image.digest=$digest"',
    'fi',
    'helm upgrade "$release" "$chart" "$@"',
    ')',
  ].join('\n');

/**
 * Offer a container update only when the scan found a newer release.
 * @param {UpdatesDeps} deps - The system
 * @param {string | null} version - The Vespiary version the scan found
 * @param {UpdateState} state - Whether the version on disk can be upgraded
 * @returns {string | null} The upgrade command, if available
 */
export const imageCommand = (deps, version, state) => {
  if (!version || state !== 'outdated') {
    return null;
  }
  return deps.env.KUBERNETES_SERVICE_HOST
    ? helmUpdateCommand(version)
    : composeUpdateCommand(version, deps.env.VESPIARY_COMPOSE_FILE);
};

// The data directory does not identify the unit's scope or all its options.
const serviceRefreshNote =
  'Before restarting, rerun vespiary install service in the existing scope (--systemd-system with sudo or --systemd-user as the service user). Keep --home, any --config override and --user for a system unit. If the installer leaves the daemon running, restart vespiary in that scope.';

/**
 * Stop a Vespiary update at the manual unit refresh, preserving the existing
 * unit options and avoiding an automatic restart with stale units.
 *
 * @param {Pick<UpdateItem, 'command' | 'note'>} details - The current instructions
 * @param {{ container: boolean, onlyRefresh: boolean }} options - Deployment and whether installation finished
 * @returns {Pick<UpdateItem, 'command' | 'note'>} Instructions to show
 */
export const withServiceRefresh = (details, { container, onlyRefresh }) => {
  if (
    container ||
    ['win32', 'darwin'].includes(process.platform) ||
    (!details.command && !onlyRefresh)
  ) {
    return details;
  }
  const instructions = shellJoin(['printf', '%s\\n', serviceRefreshNote]);
  return {
    command: onlyRefresh
      ? instructions
      : `${details.command} && ${instructions}`,
    note: [details.note, serviceRefreshNote].filter(Boolean).join(' '),
  };
};

/**
 * Stage a tarball in a fresh directory and verify its exact manifest entry.
 * @param {string} base - The release download URL
 * @param {string} tarball - The expected release asset name
 * @param {string} sums - The downloaded checksum manifest
 * @returns {string[]}
 * Shell commands for downloading the release and checking its checksum.
 */
export const tarballDownloadSteps = (base, tarball, sums) => [
  'work=$(mktemp -d)',
  'cd "$work"',
  shellJoin(['curl', '-fsSLO', `${base}/${tarball}`]),
  shellJoin(['curl', '-fsSLO', `${base}/${sums}`]),
  `${shellJoin(['awk', '-v', `file=${tarball}`, 'substr($0, 67) == file', sums])} | sha256sum --check --strict`,
];

/**
 * The first package manager found on PATH.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {Promise<PackageManager | null>} The manager, or null
 */
export const findPackageManager = async deps => {
  for (const manager of PACKAGE_MANAGERS) {
    const path = await deps.which(MANAGER_BINARIES[manager], deps.env);

    if (path) {
      return manager;
    }
  }

  return null;
};

/**
 * Whether this process runs in a container (Docker, Podman or a pod), where
 * the image, not the daemon, owns system packages and Vespiary itself.
 *
 * @param {Pick<UpdatesDeps, 'env' | 'exists'>} deps - The system
 * @returns {Promise<boolean>} True in a container
 */
export const inContainer = async deps => {
  if (deps.env.KUBERNETES_SERVICE_HOST) {
    return true;
  }

  const docker = await deps.exists('/.dockerenv');
  const podman = await deps.exists('/run/.containerenv');

  return docker || podman;
};

/**
 * The host-side steps that move a container to a newer image. Compose checks
 * the effective pin before recreating anything. A shared-store deployment may
 * span hosts or releases, so the operator must stop its other members first.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {string} Host prerequisites
 */
export const imagePrerequisites = deps => {
  const stop =
    'For a shared PostgreSQL store, stop every Vespiary member across all hosts or releases and wait for them to exit before starting any upgraded member.';
  if (deps.env.KUBERNETES_SERVICE_HOST) {
    return `Update the release's image tag and any pinned image digest. ${stop} On Kubernetes, scale the StatefulSets to zero and wait for their member pods to exit before upgrading and restoring the replica counts.`;
  }
  return `With Compose, use the Compose files from the target release and prepare the host for review isolation before running the command. The host must allow unprivileged user namespaces and have the vespiary-container profile loaded if AppArmor is enabled. Set VESPIARY_IMAGE in the project's .env for manual upgrades. ${stop} For other container deployments, update the image in your deployment configuration.`;
};

/**
 * Presents a manual update, including the host prerequisites for image upgrades.
 * @param {Pick<UpdateItem, 'id' | 'install' | 'command' | 'note'>} item - The update
 * @param {string} [prefix] - Text immediately before the shell command
 * @returns {string} The action text
 */
export const manualUpdateAction = (item, prefix = '') => {
  if (!item.command) {
    return item.note ?? '';
  }
  if (item.id === 'vespiary' && item.install === 'image' && item.note) {
    return `${item.note} Run ${item.command}`;
  }

  return `${prefix}${item.command}`;
};

/**
 * The value of a `Key: value` line in a package manager's output.
 *
 * @param {string} output - The output
 * @param {string} key - The key, such as `Candidate`
 * @returns {string | null} The value, null when missing or `(none)`
 */
const field = (output, key) => {
  const pattern = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm');
  const value = pattern.exec(output)?.[1]?.trim();

  return value && value !== '(none)' ? value : null;
};

/**
 * The environment of a package query: the daemon's without secrets, in the C
 * locale so the `Key: value` lines are in English.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {NodeJS.ProcessEnv} The environment
 */
const queryEnv = deps => ({ ...minimalEnv(deps.env), LC_ALL: 'C' });

/**
 * Installed and candidate versions of a Debian package, from the local
 * package lists (no root, no network; as fresh as the last `apt-get update`).
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const aptQuery = async (deps, name) => {
  const result = await deps.run('apt-cache', ['policy', name], {
    env: queryEnv(deps),
    timeoutMs: QUERY_TIMEOUT_MS,
  });

  if (result.code !== 0) {
    return { installed: null, candidate: null };
  }

  return {
    installed: field(result.stdout, 'Installed'),
    candidate: field(result.stdout, 'Candidate'),
  };
};

/**
 * Installed and sync-database versions of an Arch package.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const pacmanQuery = async (deps, name) => {
  const options = { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS };
  const local = await deps.run('pacman', ['-Q', name], options);

  if (local.code !== 0) {
    return { installed: null, candidate: null };
  }

  const remote = await deps.run('pacman', ['-Si', name], options);

  return {
    installed: local.stdout.trim().split(/\s+/)[1] ?? null,
    candidate: remote.code === 0 ? field(remote.stdout, 'Version') : null,
  };
};

/**
 * Read available RPM upgrades only from the local dnf cache.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} name - The package
 * @returns {Promise<{ installed: string | null, candidate: string | null }>}
 * The versions
 */
const rpmQuery = async (deps, name) => {
  const result = await deps.run(
    'rpm',
    ['-q', '--queryformat', '%{VERSION}-%{RELEASE}', name],
    { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS }
  );

  if (result.code !== 0) {
    return { installed: null, candidate: null };
  }
  const upgrades = await deps.run(
    'dnf',
    [
      '--cacheonly',
      '--quiet',
      'repoquery',
      '--upgrades',
      '--latest-limit=1',
      '--queryformat',
      '%{version}-%{release}',
      name,
    ],
    { env: queryEnv(deps), timeoutMs: QUERY_TIMEOUT_MS }
  );
  const candidate = upgrades.stdout.trim();
  return {
    installed: result.stdout.trim(),
    candidate:
      upgrades.code === 0 && /^[a-zA-Z0-9._+~^-]{1,128}$/.test(candidate)
        ? candidate
        : null,
  };
};

const QUERIES = { apt: aptQuery, pacman: pacmanQuery, dnf: rpmQuery };

/**
 * The first of a tool's package names the manager has installed, with its
 * installed and candidate versions.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {PackageManager} manager - The package manager
 * @param {readonly string[]} names - Package names to try
 * @returns
 * {Promise<{ name: string, installed: string, candidate: string | null } | null>}
 * The package, or null when the manager did not install the tool
 */
export const queryPackage = async (deps, manager, names) => {
  for (const name of names) {
    const found = await QUERIES[manager](deps, name);

    if (found.installed) {
      return { name, installed: found.installed, candidate: found.candidate };
    }
  }

  return null;
};

/**
 * The command that upgrades packages, for the owner to run: Vespiary never
 * runs it, because it needs root. Arch does not support partial upgrades, so
 * pacman upgrades the whole system.
 *
 * @param {PackageManager} manager - The package manager
 * @param {string[]} names - The packages
 * @returns {string} The command
 */
export const upgradeCommand = (manager, names) => {
  const list = names.join(' ');

  switch (manager) {
    case 'apt':
      return `sudo apt-get update && sudo apt-get install --only-upgrade -y ${list}`;
    case 'pacman':
      return 'sudo pacman -Syu';
    default:
      return `sudo dnf upgrade -y ${list}`;
  }
};

/**
 * The command that installs a missing tool, for the owner to run.
 *
 * @param {PackageManager} manager - The package manager
 * @param {readonly string[]} names - The tool's package names; the first is
 * installed
 * @returns {string} The command
 */
export const installCommand = (manager, names) => {
  const name = names[0] ?? '';

  switch (manager) {
    case 'apt':
      return `sudo apt-get install -y ${name}`;
    case 'pacman':
      return `sudo pacman -S ${name}`;
    default:
      return `sudo dnf install -y ${name}`;
  }
};

/**
 * The command that restarts the daemon, after its package or its Node.js
 * changed on disk.
 *
 * @param {string} home - The data folder
 * @returns {string} The command
 */
export const restartCommand = home =>
  home.startsWith('/var/lib/')
    ? 'sudo systemctl restart vespiary'
    : 'systemctl --user restart vespiary';
