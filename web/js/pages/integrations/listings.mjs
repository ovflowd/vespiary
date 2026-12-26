import { serverUpdate } from '../../lib/server-update.mjs';

export const starters = [
  {
    name: 'filesystem',
    description: 'Browse files under an allowed directory.',
    publisher: 'Model Context Protocol',
    command: 'mcp-server-filesystem',
    args: ['.'],
    tools: [{ name: 'list_directory', description: 'List a directory' }],
  },
  {
    name: 'git',
    description: 'Inspect repository history.',
    publisher: 'Model Context Protocol',
    command: 'mcp-server-git',
    args: [],
    tools: [{ name: 'git_log', description: 'Read the commit log' }],
  },
].map(server => ({
  ...server,
  transport: 'stdio',
  version: 'local',
  env: {},
  global: false,
  projects: {},
  jobs: {},
  tags: ['local'],
}));
/**
 * @param {any} data - Owner catalog
 * @returns {any[]} Catalog listings with the source-specific publication and
 * installation metadata
 */
export function listings(data) {
  /** @type {any[]} */
  const items = [];
  const add = append(data, items);
  for (const server of starters) {
    if (!data.servers?.[server.name]) {
      add(server, 'servers', null);
    }
  }
  for (const entry of Object.values(data.servers ?? {})) {
    add(
      { ...entry.server, checksum: entry.checksum },
      'servers',
      entry,
      entry.hub
    );
  }
  for (const entry of Object.values(data.skills ?? {})) {
    add(entry.skill, 'skills', entry, entry.hub);
  }
  for (const [hub, index] of Object.entries({
    ...data.hubs,
    ...(data.bundled ? { vespiary: data.bundled } : {}),
  })) {
    for (const pin of index.items) {
      addPublication(data, add, hub, pin);
    }
  }
  directory(data, add);
  return items;
}
/** @param {any} data - Installed declarations
 * @param {ReturnType<typeof append>} add - Append listing
 * @param {string} hub - Publication source
 * @param {any} pin - Published version */
function addPublication(data, add, hub, pin) {
  if (!pin.server) {
    const installed = data.skills?.[pin.name];
    if (installed?.hub !== hub || installed.skill.checksum !== pin.checksum) {
      add(pin, 'skills', null, hub);
    }
    return;
  }
  const installed = data.servers?.[pin.name];
  if (installed?.hub !== hub || installed.checksum !== pin.checksum) {
    const update = installed && {
      revision: installed.revision,
      ...serverUpdate(installed, hub, pin.server),
    };
    add({ ...pin.server, ...pin, update }, 'servers', null, hub);
  }
}

/** @param {any} data - Source metadata
 * @param {ReturnType<typeof append>} add - Append listing */
function directory(data, add) {
  if (data.sources?.registry !== false) {
    for (const row of data.registry ?? []) {
      add(
        {
          ...row,
          registry: true,
          publisher: row.name.split('/')[0],
          tags: ['Registry'],
          sourceUrl: 'https://registry.modelcontextprotocol.io/',
          status: 'Unverified',
        },
        'servers',
        null,
        'MCP Registry'
      );
    }
  }
}

/**
 * @param {any} item - Installed version under review
 * @returns {{
 * action: 'remove'; kind: string; name: string; reviewedRevision?: string;
 * hub?: string; checksum?: string
 * }} The removal request with the installed entry's review identity
 */
export function removalFor({ category: kind, name, entry }) {
  const identity =
    kind === 'servers'
      ? { reviewedRevision: entry.revision }
      : { hub: entry.hub, checksum: entry.skill.checksum };
  return { action: 'remove', kind, name, ...identity };
}

/**
 * @param {any} item - Selected version
 * @returns {any} The install or save action for the listing: a `save` with the
 * server's declaration, or an `install` or `scope` pinned to a checksum
 */
export function actionFor(item) {
  const { entry, hub, name, checksum, category } = item;
  const server = category === 'servers';
  if (server && (entry || !hub)) {
    return {
      action: 'save',
      ...(entry && { reviewedRevision: entry.revision }),
      server: entry?.server ?? starters.find(s => s.name === name),
    };
  }
  const pin = { action: entry ? 'scope' : 'install', hub, name, checksum };
  if (!server) {
    return pin;
  }
  return item.update
    ? { ...pin, reviewedRevision: item.update.revision }
    : { ...pin, global: false, projects: {} };
}

/** The mark behind its name says that an entry is verified.
 * @param {string|undefined} status - Publication status
 * @returns {string | undefined} The verification warning, or undefined when
 * verified
 */
const doubt = status => (status === 'verified' ? undefined : status);

/** @param {any} data - Catalog
 * @param {any[]} items - Output
 * @returns {(value: Record<string, unknown>, category: string,
 * entry: object | null, hub?: string) => void} A callback that appends the
 * listing once per catalog identity
 */
function append(data, items) {
  const seen = new Set();
  /** @param {any} value - Declaration
   * @param {string} category - Filter
   * @param {any} entry - Installed state
   * @param {string} [hub] - Index */
  return (value, category, entry, hub = '') => {
    const id = [category, hub, value.name, value.checksum].join('_');
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    const installed = !!entry;
    const origin = data.servers?.[value.name];
    items.push({
      ...value,
      entry,
      kindLabel: category === 'servers' ? 'MCP server' : 'Skill',
      license: hub === 'vespiary' ? 'BUSL-1.1' : undefined,
      sourceUrl: value.sourceUrl ?? sourceLink(data, hub),
      scope:
        category === 'skills'
          ? data.skills?.[value.name]
          : (value.update || origin?.hub === hub) && origin?.server,
      jobs: (data.jobs ?? []).filter((/** @type {any} */ job) =>
        job[category]?.some((/** @type {any} */ row) => row.name === value.name)
      ),
      hub,
      id,
      category,
      icon: 'integrations',
      count: Number(installed),
      recent: 0,
      meta: [
        value.publisher,
        value.version,
        installed ? 'Installed' : doubt(value.status),
      ]
        .filter(Boolean)
        .join(' · '),
    });
  };
}

/** @param {any} data - Published indexes
 * @param {string} hub - Source
 * @returns {string | undefined} The listing's source URL, if supplied by its
 * hub
 */
function sourceLink(data, hub) {
  if (hub === 'vespiary') {
    return 'https://github.com/ovflowd/vespiary';
  }
  return data.hubs?.[hub]?.source?.url;
}
