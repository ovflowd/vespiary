import { dirname, join, sep } from 'node:path';

import { z } from 'zod';

import { AGENTS, planAgentInstall } from '#cli/installers.mjs';
import { minimalEnv } from '#core/process.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import {
  AGENT_TARGETS,
  IMAGE_AGENT_PREFIX,
  IMAGE_BUILD_ARGS,
  SYSTEM_TOOLS,
  VESPIARY_IMAGE,
  VESPIARY_PACKAGE,
  VESPIARY_RELEASES,
  VESPIARY_REPO,
} from './constants.mjs';
import {
  cachedLatest,
  npmLatest,
  vespiaryLatest,
  vespiaryLineLatest,
} from './latest.mjs';
import {
  packageOwner,
  packageUpdate,
  resolved,
  updateDocs,
} from './ownership.mjs';
import { findPackageManager, inContainer, restartCommand } from './system.mjs';
import { binaryVersion, systemItem } from './tools.mjs';
import { isPrerelease, lineOf, stateOf } from './versions.mjs';

/**
 * @import {
 *   InstallKind,
 *   LatestVersion,
 *   PackageManager,
 *   ScanContext,
 *   UpdateItem,
 *   UpdatesDeps,
 * } from './types.d.ts'
 */

/**
 * @typedef {object} HowInstalled
 * @property {InstallKind} install - How it was installed
 * @property {boolean} applicable - Whether the daemon may update it
 * @property {string | null} command - What to run by hand
 * @property {string | null} note - Why, when it is not obvious
 */

const packageJson = z.object({ version: z.string().min(1).max(64) });

/**
 * Whether every path is writable by the daemon.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string[]} paths - The paths
 * @returns {Promise<boolean>} True when all are
 */
const allWritable = async (deps, paths) => {
  for (const path of paths) {
    const ok = await deps.writable(path);

    if (!ok) {
      return false;
    }
  }

  return true;
};

/**
 * The npm prefix a package was installed under, from a file inside it.
 *
 * @param {string} real - A resolved path inside the package
 * @param {string} name - The package name
 * @returns {string | null} The prefix, or null when it is not in one
 */
export const npmPrefixOf = (real, name) => {
  const marker = `${sep}lib${sep}node_modules${sep}${name}${sep}`;
  const at = `${real}${sep}`.indexOf(marker);

  return at === -1 ? null : real.slice(0, at);
};

/**
 * How an npm-installed package can be updated: by the daemon when it owns the
 * prefix, else by hand (with sudo when root owns it).
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{ prefix: string, name: 'claude' | 'codex', version: string }}
 * target - The prefix, the agent and the version to install
 * @returns {Promise<HowInstalled>} How
 */
const npmInstall = async (deps, { prefix, name, version }) => {
  const [step] = planAgentInstall([{ name, version }], {
    method: 'npm',
    prefix,
    env: minimalEnv(deps.env),
  });
  const modules = join(prefix, 'lib', 'node_modules');
  const owned = await allWritable(deps, [
    join(modules, AGENTS[name].npm),
    modules,
    step.binDir,
  ]);
  const command = shellJoin([step.command, ...step.args]);

  return {
    install: 'npm',
    applicable: owned,
    command: owned ? command : `sudo ${command}`,
    note: owned ? null : `${prefix} is not writable by the daemon`,
  };
};

/**
 * How an agent CLI at a resolved path was installed and can be updated.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ name: 'claude' | 'codex', real: string, version: string, container: boolean }}
 * agent - The CLI, where it lives, the version to install and whether this is
 * a container
 * @returns {Promise<HowInstalled>} How
 */
const agentInstall = async (scan, { name, real, version, container }) => {
  const { deps } = scan;
  const agent = AGENTS[name];
  const prefix = npmPrefixOf(real, agent.npm);

  if (prefix === IMAGE_AGENT_PREFIX && container) {
    return {
      install: 'image',
      applicable: false,
      command: shellJoin([
        'docker',
        'build',
        '--build-arg',
        `${IMAGE_BUILD_ARGS[name]}=${version}`,
        '-t',
        'vespiary',
        '.',
      ]),
      note: 'baked into the image: rebuild it, or install a newer copy into the data volume with vespiary install agents',
    };
  }

  if (prefix) {
    return npmInstall(deps, { prefix, name, version });
  }

  const home = deps.env.HOME;

  if (
    agent.native &&
    agent.nativeBin &&
    home &&
    real.startsWith(join(home, '.local/share/claude/versions') + sep)
  ) {
    const owned = await allWritable(deps, [
      dirname(real),
      join(home, agent.nativeBin),
    ]);

    return {
      install: 'native',
      applicable: owned,
      command: shellJoin([
        'vespiary',
        'install',
        'agents',
        `${name}@${version}`,
        '--method',
        'native',
      ]),
      note: owned ? null : `${dirname(real)} is not writable by the daemon`,
    };
  }

  return {
    install: 'other',
    applicable: false,
    command: null,
    note: `installed at ${real}, outside any prefix Vespiary manages: update it the way it was installed`,
  };
};

/**
 * The environment to find and ask a provider's CLI in: the daemon's without
 * secrets, with the PATH the provider's settings give it, if any.
 *
 * @param {NodeJS.ProcessEnv} env - The daemon's environment
 * @param {Record<string, any>} settings - The provider's settings
 * @returns {NodeJS.ProcessEnv} The environment
 */
const providerEnv = (env, settings) => {
  const path = settings.env?.PATH;
  const base = { ...minimalEnv(env), LC_ALL: 'C' };

  return typeof path === 'string' ? { ...base, PATH: path } : base;
};

/**
 * One agent CLI: where it is, its version, the latest on npm, and how to
 * update it.
 *
 * @param {ScanContext} scan - The scan
 * @param {'claude' | 'codex'} name - The CLI
 * @param {boolean} container - Whether this is a container
 * @param {PackageManager | null} manager - Host package manager
 * @returns {Promise<UpdateItem>} The item
 */
const agentItem = async (scan, name, container, manager) => {
  const { deps } = scan;
  const agent = AGENTS[name];
  const settings = scan.providers[name] ?? {};
  const env = providerEnv(deps.env, settings);
  const command =
    typeof settings.command === 'string' && settings.command
      ? settings.command
      : agent.binary;
  const latest = await cachedLatest(
    scan.latest,
    { key: `npm:${agent.npm}`, now: scan.now, force: scan.force },
    () => npmLatest(deps, agent.npm)
  );
  const base = {
    id: `agent:${name}`,
    kind: /** @type {const} */ ('agent'),
    label: agent.label,
    latest: latest.version,
    source: `npm ${agent.npm}`,
  };
  const path = await deps.which(command, env);

  if (!path) {
    return {
      ...base,
      installed: null,
      state: 'missing',
      install: 'none',
      path: null,
      applicable: false,
      command: `vespiary install agents ${name}`,
      note: null,
    };
  }

  const installed = await binaryVersion(deps, path, ['--version'], env);
  const real = await resolved(deps, path);
  const owner = await packageOwner(deps, { container, manager }, path, real);
  if (owner) {
    const details = packageUpdate(owner, installed, latest.version);
    return { ...base, path: real, ...details };
  }
  const how = await agentInstall(scan, {
    name,
    real,
    version: latest.version ?? 'latest',
    container,
  });

  return {
    ...base,
    installed,
    state: stateOf(installed, latest.version),
    path: real,
    ...how,
    note: how.note ?? (latest.error ? `latest unknown: ${latest.error}` : null),
  };
};

/**
 * The command that moves a container to a newer image: the image owns the
 * system packages and Vespiary itself.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {string} version - The Vespiary version to move to
 * @returns {string} The command
 */
const imageCommand = (deps, version) =>
  deps.env.KUBERNETES_SERVICE_HOST
    ? `helm upgrade <release> <chart> --reuse-values --set ${shellQuote(`image.tag=${version}`)}`
    : `docker pull ${shellQuote(`${VESPIARY_IMAGE}:${version}`)} && docker compose up -d`;

/**
 * The commands that install a release's tarball into an npm prefix, the way
 * the README does by hand: download the tarball and the release's
 * `SHA256SUMS`, check one against the other, install the checked file, then
 * restart. Vespiary is only published there, never on npm.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ prefix: string, version: string | null }} target - The prefix
 * Vespiary is in and the release to install, null when none is known
 * @returns {Promise<string | null>} The command, or null without a release
 */
const releaseCommand = async (scan, { prefix, version }) => {
  if (!version) {
    return null;
  }

  const modules = join(prefix, 'lib', 'node_modules');
  const owned = await allWritable(scan.deps, [
    join(modules, VESPIARY_PACKAGE),
    modules,
    join(prefix, 'bin'),
  ]);
  const tarball = `vespiary-${version}.tgz`;
  const base = `${VESPIARY_RELEASES}/download/v${version}`;
  const install = shellJoin([
    ...(owned ? [] : ['sudo']),
    'npm',
    'install',
    '--global',
    '--prefix',
    prefix,
    `./${tarball}`,
  ]);

  return [
    'cd "$(mktemp -d)"',
    shellJoin(['curl', '-fsSLO', `${base}/${tarball}`]),
    shellJoin(['curl', '-fsSLO', `${base}/SHA256SUMS`]),
    'sha256sum --check --ignore-missing SHA256SUMS',
    install,
    restartCommand(scan.home),
  ].join(' && ');
};

/**
 * How Vespiary itself was installed and the commands that update it. The
 * daemon never updates itself: the new version needs a restart, and on a
 * system service the package belongs to root.
 *
 * @param {ScanContext} scan - The scan
 * @param {{ container: boolean, version: string | null }} target - Whether
 * this is a container, and the version to move to, null when none is known
 * @returns {Promise<{ install: InstallKind, command: string | null }>} How
 */
const vespiaryInstall = async (scan, { container, version }) => {
  if (['win32', 'darwin'].includes(process.platform)) {
    return { install: 'other', command: null };
  }
  const { deps } = scan;
  const root = deps.packageRoot;

  if (container) {
    return {
      install: 'image',
      command: imageCommand(deps, version ?? 'latest'),
    };
  }

  const checkout = await deps.exists(join(root, '.git'));
  const restart = restartCommand(scan.home);

  if (checkout) {
    return {
      install: 'checkout',
      command: `${shellJoin(['git', '-C', root, 'pull', '--ff-only'])} && ${shellJoin(['npm', '--prefix', root, 'ci', '--omit=dev'])} && ${restart}`,
    };
  }

  const prefix = npmPrefixOf(root, VESPIARY_PACKAGE);

  if (prefix) {
    const command = await releaseCommand(scan, { prefix, version });

    return { install: 'npm', command };
  }

  return { install: 'other', command: null };
};

/**
 * The version Vespiary can move to. A release follows the latest release; a
 * prerelease also follows the newer prereleases of its own line, so
 * `0.3.0-rc.1` is offered `0.3.0-rc.2` before `0.3.0` is out.
 *
 * @param {ScanContext} scan - The scan
 * @param {string} installed - The version on disk
 * @returns {Promise<LatestVersion>} The target, and for a prerelease the
 * latest release beside it
 */
const vespiaryLatestFor = (scan, installed) => {
  const { deps, now, force } = scan;

  if (!isPrerelease(installed)) {
    return cachedLatest(scan.latest, { key: 'vespiary', now, force }, () =>
      vespiaryLatest(deps, now)
    );
  }

  const line = lineOf(installed);

  return cachedLatest(
    scan.latest,
    { key: `vespiary:${line}`, now, force },
    () => vespiaryLineLatest(deps, now, line)
  );
};

/**
 * Why a release lookup has no fresh version.
 *
 * @param {LatestVersion} latest - The lookup
 * @returns {string | null} The issue, if any
 */
const releaseIssue = latest => {
  if (latest.error) {
    return `latest unknown: ${latest.error}`;
  }
  return latest.version ? null : 'no release published yet';
};

/**
 * What a prerelease newer than every release is next to the releases.
 *
 * @param {string | null | undefined} stable - The latest release
 * @returns {string} The note
 */
const prereleaseNote = stable =>
  stable
    ? `newer than the latest release ${stable}`
    : 'no release is out yet, only pre-releases';

/**
 * Vespiary itself: the running version, the one on disk (a restart pending
 * when they differ) and the latest release.
 *
 * @param {ScanContext} scan - The scan
 * @param {{container:boolean, manager: PackageManager | null}} host - System details
 * @returns {Promise<UpdateItem>} The item
 */
const vespiaryItem = async (scan, host) => {
  const { deps } = scan;
  const { container } = host;
  const manifest = join(deps.packageRoot, 'package.json');
  const text = await deps.readText(manifest);
  const onDisk = packageJson.parse(JSON.parse(text)).version;
  const running = deps.runningVersion;
  const restartPending = onDisk !== running;
  const latest = await vespiaryLatestFor(scan, onDisk);
  const owner = await packageOwner(deps, host, manifest, manifest);
  const base = {
    id: 'vespiary',
    kind: /** @type {const} */ ('vespiary'),
    label: 'Vespiary',
    path: deps.packageRoot,
    restartPending,
  };
  if (owner) {
    const details = packageUpdate(owner, onDisk, latest.version);
    if (restartPending) {
      details.command = restartCommand(scan.home);
      details.note = `${onDisk} is installed. Restart the daemon before upgrading again.`;
    }
    return { ...base, ...details };
  }
  const desktop = ['win32', 'darwin'].includes(process.platform);
  const how = await vespiaryInstall(scan, {
    container,
    version: latest.version,
  });
  const state = stateOf(onDisk, latest.version);
  const notes = [
    desktop
      ? 'Update manually using the per-user installer and restart the login service'
      : null,
    restartPending
      ? `${onDisk} is installed: restart the daemon to run it`
      : null,
    releaseIssue(latest),
    state === 'current' && !restartPending && isPrerelease(onDisk)
      ? prereleaseNote(latest.stable)
      : null,
  ].filter(Boolean);

  // The newest version is already on disk: only the restart is left.
  const onlyRestart =
    !desktop && restartPending && state === 'current' && !container;

  return {
    ...base,
    installed: running,
    latest: latest.version,
    source: `GitHub releases ${VESPIARY_REPO}`,
    state,
    applicable: false,
    install: how.install,
    command: onlyRestart ? restartCommand(scan.home) : how.command,
    note: notes.length ? notes.join('; ') : null,
  };
};

/**
 * Everything this node can report: the agent CLIs, the system tools and
 * Vespiary. Latest versions come from the cache unless they are stale or
 * `force` is set.
 *
 * @param {ScanContext} scan - The system, settings, cache, time and force
 * @returns {Promise<UpdateItem[]>} The items
 */
export const inspectNode = async scan => {
  const container = await inContainer(scan.deps);
  const found = await findPackageManager(scan.deps);
  const manager = container ? null : found;
  /** @type {UpdateItem[]} */
  const items = [];

  for (const name of AGENT_TARGETS) {
    const item = await agentItem(scan, name, container, manager);

    items.push(item);
  }

  for (const tool of SYSTEM_TOOLS) {
    const item = await systemItem(scan, tool, { container, manager });

    if (item) {
      items.push(item);
    }
  }

  const self = await vespiaryItem(scan, { container, manager });

  items.push(self);

  for (const item of items) {
    if (!item.applicable && !item.command) {
      item.docsUrl = updateDocs(item.id);
      item.note ??= 'Vespiary could not identify the installation method.';
    }
  }
  return items;
};
