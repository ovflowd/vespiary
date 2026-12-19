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
/** @param {any} data - Owner catalog */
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
    for (const skill of index.items) {
      if (
        !items.some(row => row.hub === hub && row.checksum === skill.checksum)
      ) {
        if (skill.server) {
          add({ ...skill.server, ...skill }, 'servers', null, hub);
        } else {
          add(skill, 'skills', null, hub);
        }
      }
    }
  }
  directory(data, add);
  return items;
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

/** @param {any} item - Selected version */
export function actionFor(item) {
  const { entry, hub, name, checksum, category } = item;
  const server = category === 'servers';
  const initial =
    server && (entry || !hub)
      ? {
          action: 'save',
          server: entry?.server ?? starters.find(s => s.name === name),
        }
      : {
          action: entry ? 'scope' : 'install',
          hub,
          name,
          checksum,
          ...(server
            ? {
                global: item.scope?.global ?? false,
                projects: item.scope?.projects ?? {},
              }
            : {}),
        };
  return initial;
}

/** @param {any} data - Catalog
 * @param {any[]} items - Output */
function append(data, items) {
  /** @param {any} value - Declaration
   * @param {string} category - Filter
   * @param {any} entry - Installed state
   * @param {string} [hub] - Index */
  return (value, category, entry, hub = '') => {
    const installed = !!entry;
    const origin = data.servers?.[value.name];
    items.push({
      ...value,
      entry,
      kindLabel: category === 'servers' ? 'MCP server' : 'Skill',
      license: hub === 'vespiary' ? 'MIT' : undefined,
      sourceUrl: value.sourceUrl ?? sourceLink(data, hub),
      scope:
        category === 'skills'
          ? data.skills?.[value.name]
          : origin?.hub === hub && origin?.server,
      jobs: (data.jobs ?? []).filter((/** @type {any} */ job) =>
        job[category]?.some((/** @type {any} */ row) => row.name === value.name)
      ),
      hub,
      id: [category, hub, value.name, value.checksum].join('_'),
      category,
      icon: 'integrations',
      count: Number(installed),
      recent: 0,
      meta: [
        value.publisher,
        value.version,
        installed ? 'Installed' : value.status,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  };
}

/** @param {any} data - Published indexes
 * @param {string} hub - Source */
function sourceLink(data, hub) {
  if (hub === 'vespiary') {
    return 'https://github.com/ovflowd/vespiary';
  }
  return data.hubs?.[hub]?.source?.url;
}
