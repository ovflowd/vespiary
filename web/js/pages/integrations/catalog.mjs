import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { CheckField, SelectField } from '../../components/fields.mjs';
import {
  MarketBack,
  MarketplaceDetail,
  SkillFiles,
  catalogueHref,
} from '../../components/marketplace.mjs';
import { ReleaseNotes } from '../../components/release-notes.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card, DataTable, Empty, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { parseChangelog, releaseOrder } from '../../lib/release-notes.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location, href, jobPath } from '../../lib/router.mjs';
import { Activity } from './activity.mjs';
import {
  confirmRemovals,
  download,
  Editor,
  sourceLink,
  unsignedWarning,
} from './hubs.mjs';
import { actionFor, listings, removalFor, starters } from './listings.mjs';
import { Policies } from './policies.mjs';
import { publicationInfo } from './publication-info.mjs';

const path = '/integrations/marketplace';

export { actionFor, listings };
/**
 * Keep notes and installation markers scoped to the same publisher.
 * @param {{item:any}} props - Selected publication and related pins
 */
const Versions = ({ item }) => {
  const rows = [item, ...(item.related ?? [])];
  const versions = new Map();
  for (const row of rows) {
    const notes = row.changelog ?? row.files?.['CHANGELOG.md'] ?? '';
    const entries = parseChangelog(notes);
    for (const release of entries.length
      ? entries
      : [{ version: row.version, notes }]) {
      if (release.version && !versions.get(release.version)?.notes) {
        versions.set(release.version, release);
      }
    }
  }
  const releases = [...versions.values()].toSorted((a, b) =>
    releaseOrder(b.version, a.version)
  );
  return html`<${ReleaseNotes}
    releases=${releases}
    installed=${rows.find(row => row.entry)?.version}
  />`;
};

/** @param {any} item - Selected publication
 * @param {any} initial - Proposed action */
function declaration(item, initial) {
  if (item.registry) {
    return { packages: item.packages, remotes: item.remotes };
  }
  return (
    item.entry?.server ?? item.update?.server ?? item.server ?? initial.server
  );
}

/** @param {{item:any}} props - Published tools and inherited approval policy */
function ToolAccess({ item }) {
  const server = item.category === 'servers';
  const declared = item.update?.server ?? item.server ?? item;
  const tools = declared.tools ?? [];
  return html`<p>
      ${server ? 'File access depends on sandbox policy.' : 'Instructions can direct agents to use their existing file, network and tool access. Tool approvals follow the job policy.'}
    </p>
    ${
      tools.length
        ? html`<${DataTable}
            caption="Tool access"
            columns=${['Tool', 'Capability', 'Approval default']}
            >${tools.map(
              (/** @type {any} */ tool) =>
                html`<tr>
                  <td>${tool.name}</td>
                  <td>${tool.description ?? 'Not declared'}</td>
                  <td>${tool.policy ?? declared.policy ?? 'ask'}</td>
                </tr>`
            )}<//
          >`
        : 'No tools declared.'
    }`;
}

/** @param {{item:any,apply:(input:any)=>void}} props - Selected item */
const Detail = ({ item, apply }) => {
  const { entry, category } = item;
  const server = category === 'servers';
  const initial = actionFor(item);
  const label = item.scope ? 'Update' : 'Install';
  const action = item.registry ? 'Configure' : label;
  const rows = [item, ...(item.related ?? [])];

  return html`<${MarketplaceDetail}
    item=${item}
    metadata=${html`<${Facts} item=${item} />`}
    action=${html`<${ActionButton} class="primary" onClick=${review}>${entry ? 'Installed · Manage' : action}<//>`}
    versions=${html`<${DataTable}
      caption="Published versions"
      columns=${['Version', 'Size', 'Date', 'Action']}
    >
      ${rows.map(
        row =>
          html`<tr>
            <td>${row.version}</td>
            <td>${row.size ?? '—'}</td>
            <td>${row.updatedAt ?? '—'}</td>
            <td>
              ${row === item ? html`<${ActionButton} onClick=${review}>${entry ? 'Manage' : label}<//>` : html`<a href=${catalogueHref(`${path}/${encodeURIComponent(row.id)}`, location.value.query)}>${row.entry ? 'Installed' : 'Review install'}</a>`}
            </td>
          </tr>`
      )}<//
    >`}
    history=${html`<${Activity} receipts=${item.receipts ?? []} category=${category} q="" names=${[item.name]} hub=${item.hub} />`}
    requirements=${html`<p>
        ${server ? 'Review the launch command, endpoints and secret references on each execution host.' : 'Requires a job with the skill enabled at installation or project scope.'}
      </p>
      ${server && html`<pre>${JSON.stringify(declaration(item, initial), null, 2)}</pre>`}`}
    permissions=${html`<${ToolAccess} item=${item} />`}
    releases=${html`<${Versions} item=${item} />`}
    review=${html`<${Card} class="stack" label="Installation review">
      <div class="row control-row between">
        <h2 id="review-pin" tabindex="-1">Review installation</h2>
        ${entry ? html`<button onClick=${() => apply(removalFor(item))}>Remove</button>` : null}
      </div>
      <strong
        >Untrusted content. Review instructions, access and scope before
        approval.</strong
      >
      ${server ? html`<pre>${JSON.stringify(declaration(item, initial), null, 2)}</pre>` : html`<${SkillFiles} files=${item.files ?? {}} />`}
      <${PinApproval} item=${item} apply=${apply} />
      <${InstallControls} item=${item} initial=${initial} apply=${apply} />
    <//>`}
  /> `;
};

/** @param {{item:any,apply:(input:any)=>void}} props - Owner review */
const PinApproval = ({ item, apply }) => {
  const { entry, hub, category } = item;
  const server = category === 'servers';
  const approve = entry?.approvalId && !entry.approved;
  const unsigned = !server && hub && item.status !== 'verified';
  if (!unsigned && !approve) {
    return null;
  }
  return html`<div class="row control-row">
    ${unsigned ? html`<strong>Unsigned or unverified skill. ${unsignedWarning} Owner approval is required for this pin.</strong>` : null}
    ${approve ? html`<button onClick=${() => apply({ action: 'approve', ref: entry.approvalId })}>Approve ${server ? 'server and listed tools' : 'unsigned skill pin'}</button>` : null}
  </div>`;
};

/** @param {{id?:string}} props - Optional detail */
export const CatalogPanel = ({ id }) =>
  isAdmin()
    ? html`<${Catalog} id=${id} key=${id} />`
    : html`Owner access required.`;

/** @param {()=>Promise<void>} reload - Refresh declarations after a write */
function useCatalogAction(reload) {
  const [message, set] = useState('');
  const [pending, setPending] = useState('');
  /** @param {any} input - Owner action */
  const apply = async input => {
    if (pending) {
      return;
    }
    set('');
    setPending(
      input.action === 'install' ? 'Installing…' : 'Applying changes…'
    );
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
      await reload();
      set('Catalog updated');
    } catch (error) {
      set(String(error));
    } finally {
      setPending('');
    }
  };
  return { message, pending, apply: confirmRemovals(apply) };
}

/** @param {{id?:string}} props - Optional detail */
const Catalog = ({ id }) => {
  const resource = useResource(
    signal => api.get('/mcp-servers', { signal }),
    []
  );
  const data = resource.data ?? {};
  const items = listings(data);
  const item = items.find(row => row.id === id);
  if (item) {
    item.receipts = data.history;
    item.related = items.filter(
      row =>
        row !== item &&
        row.name === item.name &&
        row.category === item.category &&
        row.hub === item.hub
    );
    for (const row of [item, ...item.related]) {
      Object.assign(row, publicationInfo(row, data));
    }
  }
  const { message, pending, apply } = useCatalogAction(resource.reload);
  return html`<div class="stack">
    <${MarketBack} />
    ${!item && resource.loading && html`<${SkeletonCard} label="Loading marketplace item" />`}
    ${resource.error ? html`<${ErrorNotice} error=${resource.error} />` : null}
    <div role="status">${pending || message}</div>
    ${data.warning ? html`<strong>Potential instruction override or data exfiltration in catalog content.</strong>` : null}
    ${
      item
        ? html`<fieldset class="form-lock" disabled=${Boolean(pending)}>
            <${Detail} item=${item} apply=${apply} />
          </fieldset>`
        : !resource.loading &&
          html`<${Empty} title="Listing unavailable"
            ><a href=${href(path)}>Back to Marketplace</a><//
          >`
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

/** @param {{project:string,moves:boolean}} props - Chosen project, and whether a change replaces the installed version */
const ScopeNote = ({ project, moves }) => {
  const warning =
    moves &&
    html`<p class="muted">
      A project cannot stay on the installed version: any change here moves
      every project that uses it to this one.
    </p>`;
  if (project) {
    return (
      warning || html`<p>This setting applies only to the selected project.</p>`
    );
  }
  return html`<p>
      This default applies to all projects unless you choose a different setting
      for a project.
    </p>
    ${warning}`;
};

/** @param {{scope?:any,initial:any,apply:(input:any)=>void}} props - Reviewed pin or server */
const Scope = ({ scope, initial, apply }) => {
  const { data } = useResource(signal => api.get('/projects', { signal }), []);
  const [project, set] = useState('');
  const target = initial.server ?? scope ?? initial;
  const active = project
    ? (target.projects?.[project] ?? target.global)
    : target.global;
  const moves = Boolean(scope) && initial.action === 'install';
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
  return html`<${ScopeNote} project=${project} moves=${moves} />
    <form class="row control-row">
      <${SelectField}
        label="Scope"
        value=${project}
        onChange=${set}
        options=${[{ value: '', label: 'All projects (default)' }, ...options]}
      />
      ${moves ? html`<button type="button" onClick=${() => apply(initial)}>Install version with current settings</button>` : null}
      <button type="button" class="primary" onClick=${toggle}>
        ${active ? 'Disable' : 'Enable'}${initial.server ? ' and request approval' : ' pinned version'}
      </button>
    </form>`;
};

/** Move to the declaration before applying any changes. */
const review = () => document.getElementById('review-pin')?.focus();
/** @param {{item:any,initial:any,apply:(input:any)=>void}} props - Reviewed settings */
function InstallControls({ item, initial, apply }) {
  const { hub } = item;
  const server = item.category === 'servers';
  const [reviewed, setReviewed] = useState('');
  if (item.update?.changes.length && reviewed !== item.update.revision) {
    return html`<strong>Review changes to the saved configuration</strong>
      <ul>
        ${item.update.changes.map((/** @type {string} */ change) => html`<li>${change}</li>`)}
      </ul>
      <details>
        <summary>Current configuration</summary>
        <pre>${JSON.stringify(item.scope, null, 2)}</pre>
      </details>
      <${CheckField}
        label="I reviewed these changes"
        checked=${false}
        onChange=${() => setReviewed(item.update.revision)}
      />`;
  }
  if (item.registry) {
    return html`<p>
        Supply a local name, reviewed command and tools from the publisher. This
        directory does not verify launch settings.
      </p>
      <${Editor}
        initial=${{ action: 'save', server: { ...starters[0], name: '', command: '', args: [], tools: [], publisher: item.publisher, description: item.description, version: item.version } }}
        apply=${apply}
      />`;
  }
  return html`
    ${initial.server ? html`<${Policies} initial=${initial} apply=${apply} />` : null}
    ${server || hub ? html`<${Scope} scope=${item.scope} initial=${initial} apply=${apply} />` : null}
    ${
      initial.server
        ? html`<details>
            <summary>Edit declaration</summary>
            <${Editor} entityId=${item.id} initial=${initial} apply=${apply} />
          </details>`
        : null
    }
  `;
}

/** @param {{item:any}} props - Source and recent usage */
function Facts({ item }) {
  const { hub, entry } = item;
  return html`<p>${hub || 'Local declaration'}</p>
    ${sourceLink(item.sourceUrl, 'Source')}
    ${item.hubSigner && html`<p>Hub signature · ${item.hubSigner}</p>`}
    ${item.mirror && html`<p>Mirror · ${item.mirror}</p>`}
    <strong>Available in recent jobs</strong>
    ${item.jobs.map((/** @type {any} */ job) => html`<p><a href=${href(jobPath(job.id))}>${job.id}</a></p>`)}
    <p>${entry?.approved ? 'Approved' : ''}</p>`;
}
