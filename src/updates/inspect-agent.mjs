import { dirname, join, sep } from 'node:path';

import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { AGENTS } from '#providers/install-plan.mjs';
import { IMAGE_AGENT_PREFIX, IMAGE_BUILD_ARGS } from '#updates/constants.mjs';
import { cachedLatest, npmLatest } from '#updates/latest.mjs';
import { allWritable, npmInstall, npmPrefixOf } from '#updates/npm-install.mjs';
import { packageOwner, packageUpdate, resolved } from '#updates/ownership.mjs';
import { binaryVersion } from '#updates/tools.mjs';
import { stateOf } from '#updates/versions.mjs';

/** @import { HowInstalled } from './npm-install.mjs' */
/** @import { PackageManager, ScanContext, UpdateItem } from './types.d.ts' */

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
      note: 'baked into the image: review the terms and rebuild it with --build-arg ACCEPT_AGENT_TERMS=true as well, or install a newer copy into the data volume with vespiary install agents',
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
export const providerEnv = (env, settings) => {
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
export const agentItem = async (scan, name, container, manager) => {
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

export { agentInstall };
