import { useState } from 'preact/hooks';

import { SelectField } from '../../components/fields.mjs';
import {
  Marketplace,
  MarketplaceDetail,
  catalogueHref,
} from '../../components/marketplace.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location, href, jobPath } from '../../lib/router.mjs';
import { History, download, Editor, Mirror, unsignedWarning } from './hubs.mjs';
import { Policies } from './policies.mjs';

const path = '/integrations/marketplace';
const categories = { servers: 'MCP servers', skills: 'Skills' };
const starters = [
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
const examples = ['pdf', 'docx', 'xlsx'].map(name => ({
  name,
  publisher: 'Anthropic',
  description: `Work with ${name.toUpperCase()} documents. Add an owner-reviewed hub to install.`,
  tags: ['documents'],
  version: 'Reference',
}));

/** @param {any} data - Owner catalog */
export function listings(data) {
  /** @type {any[]} */
  const items = [];
  /** @param {any} value - Declaration
   * @param {string} category - Filter
   * @param {any} entry - Installed state
   * @param {string} [hub] - Index */
  const add = (value, category, entry, hub = '') => {
    const installed = !!entry;
    items.push({
      ...value,
      entry,
      scope: category === 'skills' ? data.skills?.[value.name] : undefined,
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
  for (const server of starters) {
    if (!data.servers?.[server.name]) {
      add(server, 'servers', null);
    }
  }
  for (const entry of Object.values(data.servers ?? {})) {
    add(entry.server, 'servers', entry);
  }
  for (const entry of Object.values(data.skills ?? {})) {
    add(entry.skill, 'skills', entry, entry.hub);
  }
  for (const [hub, index] of Object.entries(data.hubs ?? {})) {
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
  for (const skill of examples) {
    if (
      !items.some(row => row.category === 'skills' && row.name === skill.name)
    ) {
      add(skill, 'skills', null);
    }
  }
  return items;
}

/** @param {any} item - Selected version */
export function actionFor(item) {
  const { entry, hub, name, checksum, category } = item;
  const server = category === 'servers';
  const initial =
    server && !hub
      ? {
          action: 'save',
          server: entry?.server ?? starters.find(s => s.name === name),
        }
      : {
          action: entry ? 'scope' : 'install',
          hub,
          name,
          checksum,
          ...(server ? { global: false, projects: {} } : {}),
        };
  return initial;
}
/** @param {{item:any,apply:(input:any)=>void}} props - Selected item */
const Detail = ({ item, apply }) => {
  const { entry, hub, name, category } = item;
  const server = category === 'servers';
  const initial = actionFor(item);
  return html`<a href=${catalogueHref(path, location.value.query)}
      >Back to marketplace</a
    >
    <${MarketplaceDetail}
      item=${item}
      metadata=${html`<p>${item.meta}</p>
        <p>${item.status}</p>
        <strong>Available in recent jobs</strong>
        ${item.jobs.map((/** @type {any} */ job) => html`<p><a href=${href(jobPath(job.id))}>${job.id}</a></p>`)}
        <p>${entry?.approved ? 'Approved' : ''}</p>`}
      action=${entry ? html`<button onClick=${() => apply({ action: 'remove', kind: category, name })}>Remove</button>` : null}
    >
      <strong
        >Untrusted content. Review instructions, access and scope before
        approval.</strong
      >
      <${PinApproval} item=${item} apply=${apply} />
      <pre>
${JSON.stringify(entry?.server ?? item.server ?? item.files ?? item.tools, null, 2)}</pre>
      ${initial.server ? html`<${Policies} key=${entry?.revision} server=${initial.server} apply=${apply} />` : null}
      ${
        server || hub
          ? html`<p>
                Set global for all projects or map project IDs to true or false
                in projects.
              </p>
              <${Scope} scope=${item.scope} initial=${initial} apply=${apply} />
              <details>
                <summary>Edit declaration</summary>
                <${Editor} initial=${initial} apply=${apply} />
              </details>`
          : null
      }
    <//>`;
};

/** @param {{item:any,apply:(input:any)=>void}} props - Owner review */
const PinApproval = ({ item, apply }) => {
  const { entry, hub, category } = item;
  const server = category === 'servers';
  const approve = entry?.approvalId && !entry.approved;
  const unsigned = !server && hub && item.status !== 'verified';
  return html`<div>
    ${unsigned ? html`<strong>Unsigned or unverified skill. ${unsignedWarning} Owner approval is required for this pin.</strong>` : null}
    ${approve ? html`<button onClick=${() => apply({ action: 'approve', ref: entry.approvalId })}>Approve ${server ? 'server and listed tools' : 'unsigned skill pin'}</button>` : null}
  </div>`;
};

/** @param {{id?:string}} props - Optional detail */
export const CatalogPanel = ({ id }) =>
  isAdmin()
    ? html`<${Catalog} id=${id} key=${id} />`
    : html`Owner access required.`;

/** @param {{id?:string}} props - Optional detail */
const Catalog = ({ id }) => {
  const resource = useResource(
    signal => api.get('/mcp-servers', { signal }),
    []
  );
  const data = resource.data ?? {};
  const items = listings(data);
  const item = items.find(row => row.id === id);
  const [message, set] = useState('');
  /** @param {any} input - Owner action */
  const apply = async input => {
    try {
      if (input.action === 'approve') {
        await api.post(`/approvals/${input.ref}/approve`, {});
      } else {
        const result = await api.post('/mcp-servers', input);
        if (result.bundle) {
          download(input.name, result.bundle);
          set('Bundle exported');
          return;
        }
      }
      await resource.reload();
      set('Catalog updated');
    } catch (error) {
      set(String(error));
    }
  };
  return html`<div class="stack">
    ${resource.error ? html`<${ErrorNotice} error=${resource.error} />` : null}
    <div role="status">${message}</div>
    ${data.warning ? html`<strong>Potential instruction override or data exfiltration in catalog content.</strong>` : null}
    ${
      item
        ? html`<${Detail} item=${item} apply=${apply} />`
        : html`
            <${Marketplace}
              items=${items}
              categories=${categories}
              path=${path}
              loading=${resource.loading}
            />
            <${History} rows=${data.history ?? []} />
            <${Card} title="Skill and MCP hubs">
              ${Object.keys(data.hubs ?? {}).map(name => html`<${Mirror} key=${name} hub=${data.hubs[name]} apply=${apply} />`)}
              <p>
                Use an HTTPS index, absolute directory on the daemon, or offline
                as the URL. Add trusted PEM keys in keys and revoked
                fingerprints in revoked.
              </p>
              <${Editor}
                initial=${{ action: 'hub', hub: { name: 'example', url: 'https://example.org/index.json' } }}
                apply=${apply}
              />
            <//>
          `
    }
  </div>`;
};

/** New hub versions are informational until explicitly installed. */
export const SkillUpdates = () => {
  const { data } = useResource(
    signal => api.get('/mcp-servers', { signal }),
    []
  );
  const updates = listings(data ?? {}).filter(
    row =>
      row.category === 'skills' &&
      row.hub &&
      !row.entry &&
      data?.skills?.[row.name]?.hub === row.hub
  );
  return updates.length
    ? html`<${Card} title="Other skill versions"
        >${updates.map(row => html`<p><a href=${href(`${path}/${row.id}`)}>Review ${row.name} ${row.version}</a></p>`)}<//
      >`
    : null;
};

/** @param {{scope?:any,initial:any,apply:(input:any)=>void}} props - Reviewed pin or server */
const Scope = ({ scope, initial, apply }) => {
  const { data } = useResource(signal => api.get('/projects', { signal }), []);
  const [project, set] = useState('');
  const target = initial.server ?? scope ?? initial;
  const active = project
    ? (target.projects?.[project] ?? target.global)
    : target.global;
  const options = (data?.projects ?? []).map((/** @type {any} */ row) => ({
    value: row.id,
    label: row.name,
  }));
  /** Preserve overrides at every other scope. */
  const toggle = () => {
    const next = structuredClone(initial);
    const patch = next.server ?? next;
    if (project) {
      patch.projects = { ...patch.projects, [project]: !active };
    } else {
      patch.global = !active;
    }
    apply(next);
  };
  return html`<${SelectField}
      label="Scope"
      value=${project}
      onChange=${set}
      options=${[{ value: '', label: 'Installation default' }, ...options]}
    />
    ${scope && initial.action === 'install' ? html`<button onClick=${() => apply(initial)}>Install version with current settings</button>` : null}
    <button onClick=${toggle}>
      ${active ? 'Disable' : 'Enable'}${initial.server ? ' and request approval' : ' pinned version'}
    </button>`;
};
