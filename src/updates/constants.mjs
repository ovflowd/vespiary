/** The key-value namespace of reports, requests and the latest versions. */
export const KV_NAMESPACE = 'updates';

/** The agent CLIs the updates page covers, as `AGENTS` keys. */
export const AGENT_TARGETS = /** @type {const} */ (['claude', 'codex']);

/**
 * The Dockerfile build argument that bakes each agent CLI into the image, for
 * the command shown when the CLI lives in the read-only `/opt/agents`.
 */
export const IMAGE_BUILD_ARGS = Object.freeze({
  claude: 'CLAUDE_CODE_VERSION',
  codex: 'CODEX_VERSION',
});

/** Where the image installs agent CLIs: root-owned, read-only at run time. */
export const IMAGE_AGENT_PREFIX = '/opt/agents';

/**
 * The system tools Vespiary relies on (see `doctor`, the bare-metal guide and
 * the Dockerfile) and the runtimes its integrations use: id, label, binary,
 * version arguments and package names per manager. Node.js is the running
 * `process.execPath`, so its binary is resolved at run time. An optional tool
 * that is not there is left out instead of reported missing: Docker only
 * matters to Docker sandboxes, ssh only to git remotes over ssh, and Ollama
 * only to local models. `releases` is the GitHub repository whose latest
 * release a copy from outside a package manager is compared with.
 */
export const SYSTEM_TOOLS = Object.freeze([
  {
    id: 'node',
    label: 'Node.js',
    binary: null,
    versionArgs: ['--version'],
    packages: { apt: ['nodejs'], pacman: ['nodejs'], dnf: ['nodejs'] },
  },
  {
    id: 'git',
    label: 'git',
    binary: 'git',
    versionArgs: ['--version'],
    packages: { apt: ['git'], pacman: ['git'], dnf: ['git'] },
  },
  {
    id: 'tmux',
    label: 'tmux',
    binary: 'tmux',
    versionArgs: ['-V'],
    packages: { apt: ['tmux'], pacman: ['tmux'], dnf: ['tmux'] },
  },
  {
    id: 'bubblewrap',
    label: 'bubblewrap',
    binary: 'bwrap',
    versionArgs: ['--version'],
    packages: {
      apt: ['bubblewrap'],
      pacman: ['bubblewrap'],
      dnf: ['bubblewrap'],
    },
  },
  {
    id: 'openssh',
    label: 'OpenSSH client',
    binary: 'ssh',
    versionArgs: ['-V'],
    packages: {
      apt: ['openssh-client'],
      pacman: ['openssh'],
      dnf: ['openssh-clients'],
    },
    optional: true,
  },
  {
    id: 'docker',
    label: 'Docker',
    binary: 'docker',
    versionArgs: ['--version'],
    packages: {
      apt: ['docker-ce', 'docker.io'],
      pacman: ['docker'],
      dnf: ['docker-ce', 'moby-engine'],
    },
    optional: true,
  },
  {
    id: 'ollama',
    label: 'Ollama',
    binary: 'ollama',
    versionArgs: ['--version'],
    packages: {
      apt: ['ollama'],
      pacman: ['ollama', 'ollama-cuda', 'ollama-rocm', 'ollama-vulkan'],
      dnf: ['ollama'],
    },
    optional: true,
    // Mostly installed by its own script or app: its releases say what is
    // newer then.
    releases: 'ollama/ollama',
  },
]);

/** Package managers in the order they are looked for. */
export const PACKAGE_MANAGERS = /** @type {const} */ (['apt', 'pacman', 'dnf']);

/** The binary that tells each package manager is present. */
export const MANAGER_BINARIES = Object.freeze({
  apt: 'apt-cache',
  pacman: 'pacman',
  dnf: 'dnf',
});

export const NPM_REGISTRY = 'https://registry.npmjs.org';
export const NODE_DIST_INDEX = 'https://nodejs.org/dist/index.json';
export const VESPIARY_PACKAGE = 'vespiary';
export const VESPIARY_REPO = 'ovflowd/vespiary';

/** Releases a prerelease node reads, newest first: one page of GitHub's API. */
export const RELEASES_PAGE = 100;
export const GITHUB_API = 'https://api.github.com';
export const VESPIARY_RELEASES = 'https://github.com/ovflowd/vespiary/releases';

/** How long to wait on a GitHub limit whose answer names no time. */
export const GITHUB_LIMIT_FALLBACK_MS = 60_000;
export const VESPIARY_IMAGE = 'ghcr.io/ovflowd/vespiary';

/** How long a looked-up latest version is trusted before asking again. */
export const LATEST_TTL_MS = 6 * 3_600_000;

/** How often a node re-reads its installed versions (cheap, local). */
export const SCAN_INTERVAL_MS = 15 * 60_000;

/** How long after start the first scan runs. */
export const FIRST_SCAN_DELAY_MS = 60_000;

/** How often a node looks for an update request or a check to run. */
export const TICK_MS = 5000;

/** How often a satellite sends its report to the primary. */
export const SYNC_MS = 30_000;

/** Time limits of one registry lookup and one version or package query. */
export const FETCH_TIMEOUT_MS = 15_000;
export const QUERY_TIMEOUT_MS = 15_000;

/** The most output of a failed update kept in the report. */
export const MAX_ERROR_CHARS = 2000;

/** A version number in a tool's `--version` line. */
export const VERSION_IN_TEXT = /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?/;

/** The target of an upgrade of the system packages through the root helper. */
export const SYSTEM_PACKAGES_TARGET = 'system:packages';

/** The target of a Node.js update through the root helper. */
export const SYSTEM_NODE_TARGET = 'system:node';

/**
 * What `VESPIARY_SUPERVISED` holds under a container's supervisor that checks a
 * release's build provenance. The one of an older image says 1.
 */
export const SUPERVISOR = '2';

/**
 * What `vespiary install system-updates` installs, at fixed paths: the unit
 * the daemon may start, the helper it runs (a root-owned copy of
 * `system-helper.mjs`, with the modules it imports and Node.js's release
 * keys beside it), the helper's config, the polkit rule, and the folder of
 * the helper's result, which only root writes.
 */
export const SYSTEM_UPDATE_UNIT = 'vespiary-system-update.service';
export const SYSTEM_UPDATE_FILES = Object.freeze({
  unit: `/etc/systemd/system/${SYSTEM_UPDATE_UNIT}`,
  helper: '/usr/local/libexec/vespiary/system-update.mjs',
  helperNode: '/usr/local/libexec/vespiary/system-helper-node.mjs',
  helperRequest: '/usr/local/libexec/vespiary/system-helper-request.mjs',
  packageRelease: '/usr/local/libexec/vespiary/package-release.mjs',
  helperRelease: '/usr/local/libexec/vespiary/system-helper-release.mjs',
  provenance: '/usr/local/libexec/vespiary/release-provenance.mjs',
  keyring: '/usr/local/libexec/vespiary/node-release-keys.asc',
  config: '/etc/vespiary/system-update.json',
  polkit: '/etc/polkit-1/rules.d/50-vespiary-system-update.rules',
  resultDir: '/var/lib/vespiary-system-update',
  result: '/var/lib/vespiary-system-update/result.json',
});

/**
 * The command that installs the helper, as a node reports it for admins to
 * copy and run as root: nothing but the options the install takes.
 */
export const INSTALL_COMMAND =
  /^sudo vespiary install system-updates(?: --user [a-z_][\w-]{0,31})?(?: --vespiary-home \/[\w./+-]+)?$/;

/** Where in its data folder the daemon writes the helper's request. */
export const SYSTEM_UPDATE_REQUEST = 'system-update/request.json';

/**
 * The helper unit's own time limit: its apt commands' limits and some
 * margin.
 */
export const SYSTEM_UPDATE_TIMEOUT_MS = 35 * 60_000;

/**
 * How long the daemon waits on `systemctl start` of the helper: longer than
 * the unit's limit, so systemd stops a run that hangs before the daemon
 * gives up on it and takes the node back into service.
 */
export const SYSTEM_UPDATE_WAIT_MS = SYSTEM_UPDATE_TIMEOUT_MS + 2 * 60_000;

/** What stands before npm in a command for root. */
export const ROOT_RUNS = Object.freeze([
  'sudo',
  'env',
  'NODE_DISABLE_COMPILE_CACHE=1',
]);

/** Documentation for managing updates. */
export const UPDATES_DOCS =
  'https://github.com/ovflowd/vespiary/blob/main/docs/updates.md';
