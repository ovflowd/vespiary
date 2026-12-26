import { AGENTS } from '#providers/install-plan.mjs';

import { SYSTEM_TOOLS } from '../constants.mjs';
import { debSource, hostEcosystem } from './ecosystem.mjs';

/** @import { UpdateItem, UpdatesDeps } from '../types.d.ts' */
/** @import { AdvisoryTarget } from './types.d.ts' */

/**
 * A target and its cache key.
 *
 * @param {Omit<AdvisoryTarget, 'key'>} fields - What is asked about
 * @returns {AdvisoryTarget} The target
 */
const target = fields => ({
  ...fields,
  key: [fields.source, fields.ecosystem, fields.name, fields.version].join('|'),
});

/**
 * Whether a component is Node.js.
 *
 * @param {UpdateItem} item - The component
 * @returns {boolean} True for Node.js
 */
const isNode = item =>
  item.id === 'system:node' || /** @type {string} */ (item.kind) === 'node';

/**
 * Whether an apt version is one the distribution built: Debian's and
 * Ubuntu's archive versions carry `+dfsg`, `ubuntu` or `deb<N>u`. A
 * third-party repository's (NodeSource's `24.12.0-1nodesource1`) is
 * upstream's build, which the distribution's advisories do not describe.
 *
 * @param {string} version - The installed version
 * @returns {boolean} True for the distribution's own build
 */
const distributionBuild = version =>
  !/nodesource/i.test(version) && /\+dfsg|ubuntu\d|[~+]deb\d+u\d/.test(version);

/**
 * Whether a component's version and advisories are the distribution's, which
 * backports fixes without changing the upstream version: an apt package, but
 * not a Node.js from a third-party repository, which is upstream's.
 *
 * @param {UpdateItem} item - The component
 * @returns {boolean} True for a distribution package
 */
const fromApt = item =>
  item.install === 'package' &&
  item.source === 'apt' &&
  !(isNode(item) && !distributionBuild(item.installed ?? ''));

/**
 * The upstream version in a package version: `24.12.0` of
 * `24.12.0-1nodesource1`.
 *
 * @param {string} version - The installed version
 * @returns {string} The upstream version, or the version as is
 */
const upstreamVersion = version =>
  /^(?:\d+:)?(\d+\.\d+\.\d+)/.exec(version)?.[1] ?? version;

/**
 * The apt package names of a system tool.
 *
 * @param {UpdateItem} item - The component
 * @returns {readonly string[]} The names, empty for no known tool
 */
const aptNames = item => {
  const tool = SYSTEM_TOOLS.find(entry =>
    isNode(item) ? entry.id === 'node' : item.id === `system:${entry.id}`
  );

  return tool?.packages.apt ?? [];
};

/**
 * The npm package of an agent CLI.
 *
 * @param {UpdateItem} item - The component
 * @returns {string | null} The package, or null
 */
const npmName = item => {
  const name = item.id.replace(/^agent:/, '');
  const agent = Object.hasOwn(AGENTS, name)
    ? AGENTS[/** @type {keyof typeof AGENTS} */ (name)]
    : null;

  return agent?.npm ?? null;
};

/**
 * The OS-release ecosystem of this host, asked only when apt installed
 * something.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {UpdateItem[]} items - The components
 * @returns {Promise<string | null>} The ecosystem, or null
 */
const ecosystemFor = async (deps, items) => {
  if (!items.some(fromApt)) {
    return null;
  }

  const ecosystem = await hostEcosystem(deps);

  return ecosystem;
};

/**
 * The target of an apt package: its source package in this release's OSV
 * ecosystem.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {UpdateItem & { installed: string }} item - The component
 * @param {string | null} ecosystem - The host's ecosystem
 * @returns {Promise<AdvisoryTarget | null>} The target, or null
 */
const aptTarget = async (deps, item, ecosystem) => {
  if (!ecosystem) {
    return null;
  }

  const source = await debSource(deps, aptNames(item), item.installed);

  return source
    ? target({ itemId: item.id, source: 'osv', ecosystem, ...source })
    : null;
};

/**
 * The target of a component that is not an apt package: an agent CLI's npm
 * package, or Node.js against the core database.
 *
 * @param {UpdateItem & { installed: string }} item - The component
 * @returns {AdvisoryTarget | null} The target, or null
 */
const otherTarget = item => {
  const version = item.installed;
  const name = item.kind === 'agent' ? npmName(item) : null;

  if (name) {
    return target({
      itemId: item.id,
      source: 'osv',
      ecosystem: 'npm',
      name,
      version: item.install === 'package' ? upstreamVersion(version) : version,
    });
  }

  return isNode(item)
    ? target({
        itemId: item.id,
        source: 'node',
        ecosystem: 'Node.js',
        name: 'node',
        version: upstreamVersion(version),
      })
    : null;
};

/**
 * What to ask about each installed component: an agent CLI's npm package,
 * an apt package's source package in this release's OSV ecosystem, and
 * Node.js from anywhere else, a third-party apt repository such as
 * NodeSource's included, against the Node.js core database. Vespiary itself
 * is in no advisory database, and pacman, dnf and image packages are not
 * looked up.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {UpdateItem[]} items - The components
 * @returns {Promise<AdvisoryTarget[]>} The targets
 */
export const advisoryTargets = async (deps, items) => {
  /** @type {AdvisoryTarget[]} */
  const targets = [];
  const ecosystem = await ecosystemFor(deps, items);

  for (const item of items) {
    if (!item.installed) {
      continue;
    }

    const installed = { ...item, installed: item.installed };
    const found = fromApt(item)
      ? aptTarget(deps, installed, ecosystem)
      : otherTarget(installed);
    const resolved = await found;

    if (resolved) {
      targets.push(resolved);
    }
  }

  return targets;
};
