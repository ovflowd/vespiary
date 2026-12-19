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
        add(skill, 'skills', null, hub);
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

/** @param {{initial:any,apply:(input:any)=>void}} props - Owner action */
const Editor = ({ initial, apply }) => {
  const [text, set] = useState(JSON.stringify(initial, null, 2));
  const [error, fail] = useState('');
  /** Submit only valid JSON. */
  const submit = () => {
    try {
      apply(JSON.parse(text));
    } catch {
      fail('Enter valid JSON');
    }
  };
  return html`<label
      >Catalog action (JSON)<textarea
        rows="12"
        value=${text}
        onInput=${(/** @type {any} */ e) => set(e.target.value)}
      ></textarea>
    </label>
    ${error}<button onClick=${submit}>Apply action</button>`;
};

/** @param {any} item - Selected version */
function actionFor(item) {
  const { entry, hub, name, checksum, category } = item;
  const server = category === 'servers';
  const initial = server
    ? {
        action: 'save',
        server: entry?.server ?? starters.find(s => s.name === name),
      }
    : {
        action: 'install',
        hub,
        name,
        checksum,
        global: entry?.global ?? false,
        projects: entry?.projects ?? {},
      };
  return initial;
}
/** @param {{item:any,apply:(input:any)=>void}} props - Selected item */
const Detail = ({ item, apply }) => {
  const { entry, hub, name, category } = item;
  const server = category === 'servers';
  const initial = actionFor(item);
  const approve = server && entry && !entry.approved;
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
      <pre>
${JSON.stringify(entry?.server ?? item.files ?? item.tools, null, 2)}</pre>
      ${approve ? html`<button onClick=${() => apply({ action: 'approve', ref: entry.approvalId })}>Approve server and listed tools</button>` : null}
      ${
        server || hub
          ? html`<p>
                Set global for all projects or map project IDs to true or false
                in projects.
              </p>
              <${Scope} initial=${initial} apply=${apply} />
              <details>
                <summary>Edit declaration</summary>
                <${Editor} initial=${initial} apply=${apply} />
              </details>`
          : null
      }
    <//>`;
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
        await api.post('/mcp-servers', input);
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
            <${Card} title="Skill hubs">
              ${Object.keys(data.hubs ?? {}).map(name => html`<p>${name} <button onClick=${() => apply({ action: 'refresh', name })}>Refresh index</button> <button onClick=${() => apply({ action: 'remove', kind: 'hubs', name })}>Remove hub</button></p>`)}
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
    row => row.hub && !row.entry && data?.skills?.[row.name]?.hub === row.hub
  );
  return updates.length
    ? html`<${Card} title="Other skill versions"
        >${updates.map(row => html`<p><a href=${href(`${path}/${row.id}`)}>Review ${row.name} ${row.version}</a></p>`)}<//
      >`
    : null;
};

/** @param {{initial:any,apply:(input:any)=>void}} props - Reviewed pin or server */
const Scope = ({ initial, apply }) => {
  const { data } = useResource(signal => api.get('/projects', { signal }), []);
  const [project, set] = useState('');
  const target = initial.server ?? initial;
  const active = project
    ? (target.projects[project] ?? target.global)
    : target.global;
  const options = (data?.projects ?? []).map((/** @type {any} */ row) => ({
    value: row.id,
    label: row.name,
  }));
  /** Preserve overrides at every other scope. */
  const toggle = () => {
    const next = structuredClone(initial);
    const scope = next.server ?? next;
    if (project) {
      scope.projects[project] = !active;
    } else {
      scope.global = !active;
    }
    apply(next);
  };
  return html`<${SelectField}
      label="Scope"
      value=${project}
      onChange=${set}
      options=${[{ value: '', label: 'Installation default' }, ...options]}
    />
    <button onClick=${toggle}>
      ${active ? 'Disable' : 'Enable'}${initial.server ? ' and request approval' : ' pinned skill'}
    </button>`;
};
