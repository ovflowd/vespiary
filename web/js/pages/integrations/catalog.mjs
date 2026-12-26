import { useState } from 'preact/hooks';

import {
  MarketBack,
  MarketplaceDetail,
  catalogueHref,
} from '../../components/marketplace.mjs';
import { ReleaseNotes } from '../../components/release-notes.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { parseChangelog, releaseOrder } from '../../lib/release-notes.mjs';
import { useCatalog } from '../../lib/resources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location, href, jobPath } from '../../lib/router.mjs';
import { visibleText } from '../../lib/visible-text.mjs';
import { Activity } from './activity.mjs';
import { useReview } from './catalog-review.mjs';
import { confirmRemovals, download, sourceLink } from './hubs.mjs';
import { declaration, InstallCard, review } from './install-card.mjs';
import { actionFor, listings } from './listings.mjs';
import { policyText } from './policies.mjs';
import { publicationInfo } from './publication-info.mjs';

/** @import { Markup } from '../../types.d.ts' */

const path = '/integrations/marketplace';

export { actionFor, listings };
/**
 * Keep notes and installation markers scoped to the same publisher.
 * @param {{item:any}} props - Selected publication and related pins
 * @returns {Markup} Release notes with the installed version identified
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

/**
 * @param {{item:any}} props - Published tools and inherited approval policy
 * @returns {Markup} A note on the access that installation can grant
 */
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
                  <td>
                    ${policyText(tool.policy ?? declared.policy ?? 'ask')}
                  </td>
                </tr>`
            )}<//
          >`
        : 'No tools declared.'
    }`;
}

/** @param {{item:any,apply:(input:any)=>void,changed:boolean,onShow:()=>void}} props - Item under review, whether another version was saved since, and how to show that one
 * @returns {Markup} The listing's metadata, version history, and installation
 * controls
 */
const Detail = ({ item, apply, changed, onShow }) => {
  const server = item.category === 'servers';
  const initial = actionFor(item);
  const launch =
    server && visibleText(JSON.stringify(declaration(item, initial), null, 2));
  const rows = [item, ...(item.related ?? [])];

  return html`<${MarketplaceDetail}
    item=${item}
    metadata=${html`<${Facts} item=${item} />`}
    versions=${html`<${DataTable}
      caption="Published versions"
      columns=${['Version', 'Size', 'Date', 'Status']}
    >
      ${rows.map(
        row =>
          html`<tr>
            <td>${row.version}</td>
            <td>${row.size ?? '—'}</td>
            <td>${row.updatedAt ?? '—'}</td>
            <td>
              ${row === item ? html`<span class="muted">${row.entry ? 'Installed' : 'This page'}</span>` : html`<a href=${catalogueHref(`${path}/${encodeURIComponent(row.id)}`, location.value.query)}>${row.entry ? 'Installed' : 'Open'}</a>`}
            </td>
          </tr>`
      )}<//
    >`}
    history=${html`<${Activity} receipts=${item.receipts ?? []} category=${item.category} q="" names=${[item.name]} hub=${item.hub} />`}
    requirements=${html`<p>
        ${server ? 'Review the launch command, endpoints and secret references on each execution host.' : 'Requires a job with the skill enabled at installation or project scope.'}
      </p>
      ${server && html`<pre>${launch}</pre>`}`}
    permissions=${html`<${ToolAccess} item=${item} />`}
    releases=${html`<${Versions} item=${item} />`}
    review=${html`<${InstallCard}
      item=${item}
      initial=${initial}
      apply=${apply}
      changed=${changed}
      onShow=${onShow}
    />`}
  /> `;
};

/**
 * @param {{id?:string}} props - Optional detail
 * @returns {Markup} The marketplace or its owner-access message
 */
export const CatalogPanel = ({ id }) =>
  isAdmin()
    ? html`<${Catalog} id=${id} key=${id} />`
    : html`Owner access required.`;

/** @param {()=>Promise<void>} reload - Refresh declarations after a write
 * @param {()=>void} saved - Hears of a declaration this page wrote itself
 * @returns {{
 * message: string;
 * pending: string;
 * apply: (input: unknown) => Promise<void | false>
 * }} The feedback, pending action, and confirmed submission handler
 */
function useCatalogAction(reload, saved) {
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
      if (input.action !== 'approve') {
        saved();
      }
      set('Catalog updated');
    } catch (error) {
      set(String(error));
    } finally {
      setPending('');
    }
  };
  return { message, pending, apply: confirmRemovals(apply) };
}

/**
 * @param {any} [item] - Server, or a new version that compares itself with it
 * @returns {any} The revision, if the item has one.
 */
const revisionOf = item => (item?.entry ?? item?.update)?.revision;

/**
 * @param {{id?:string}} props - Optional detail
 * @returns {Markup} The marketplace result or listing detail with loading and
 * error feedback
 */
const Catalog = ({ id }) => {
  const resource = useCatalog();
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
  const { shown, changed, accept, restart } = useReview(item, revisionOf(item));
  const { message, pending, apply } = useCatalogAction(
    resource.reload,
    restart
  );
  /** Goes on with the new declaration, from its top. */
  const show = () => {
    accept();
    review();
  };
  return html`<div class="stack">
    <${MarketBack} />
    ${!item && resource.loading && html`<${SkeletonCard} label="Loading marketplace item" />`}
    ${resource.error ? html`<${ErrorNotice} error=${resource.error} />` : null}
    <div role="status">${pending || message}</div>
    ${data.warning ? html`<strong>Potential instruction override or data exfiltration in catalog content.</strong>` : null}
    ${
      shown
        ? html`<fieldset class="form-lock" disabled=${Boolean(pending)}>
            <${Detail}
              item=${shown}
              apply=${apply}
              changed=${changed && !pending}
              onShow=${show}
            />
          </fieldset>`
        : !resource.loading &&
          html`<${Empty} title="Listing unavailable"
            ><a href=${href(path)}>Back to Marketplace</a><//
          >`
    }
  </div>`;
};

/** New hub versions are informational until explicitly installed.
 * @returns {Markup} Links to other installed skill versions when available
 */
export const SkillUpdates = () => {
  const { data } = useCatalog();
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

/**
 * @param {{item:any}} props - Source and recent usage
 * @returns {Markup} The listing's origin, signature, and source link
 */
function Facts({ item }) {
  const { hub, entry } = item;
  return html`<p>${hub ? `Hub · ${hub}` : 'Defined on this installation'}</p>
    ${sourceLink(item.sourceUrl, 'Source')}
    ${item.hubSigner && html`<p>Hub signature · ${item.hubSigner}</p>`}
    ${item.mirror && html`<p>Mirror · ${item.mirror}</p>`}
    ${
      item.jobs.length > 0 &&
      html`<strong>Used in recent jobs</strong>
        ${item.jobs.map((/** @type {any} */ job) => html`<p><a href=${href(jobPath(job.id))}>${job.title ?? job.id}</a></p>`)}`
    }
    ${entry?.approved && html`<p>Approved</p>`}`;
}
