import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { RELEASES_URL } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { parseChangelog, releaseOrder } from '../lib/release-notes.mjs';
import { status } from '../lib/status.mjs';
import { Modal } from './dialog.mjs';
import { SelectField } from './fields.mjs';
import { ReleaseNotes } from './release-notes.mjs';
import { SkeletonText } from './skeleton.mjs';
import { Card } from './ui.mjs';

/** @import { Release } from '../lib/release-notes.mjs' */

const repositories = new Map([
  ['vespiary', 'ovflowd/vespiary'],
  ['agent:codex', 'openai/codex'],
  ['agent:claude', 'anthropics/claude-code'],
]);

/**
 * The installed changelog is also available without upstream access.
 * @param {AbortSignal} signal - Cancel on navigation
 */
const bundled = async signal => {
  const response = await fetch('/ui/CHANGELOG.md', { signal });
  if (!response.ok) {
    return [];
  }
  const source = await response.text();
  return parseChangelog(source)
    .filter(row => /^\d/.test(row.version))
    .map(row => ({
      ...row,
      url: row.url ?? `${RELEASES_URL}/tag/v${row.version}`,
    }));
};

/**
 * Combine published notes with local history, respecting the node's update line.
 * @param {any} item - Selected update report item
 * @param {AbortSignal} signal - Cancel when closed
 * @returns {Promise<Release[]>} Available history
 */
const history = async (item, signal) => {
  const component = item.id.replace(/^agent:/, '');
  const [local, remote] = await Promise.all([
    component === 'vespiary' ? bundled(signal).catch(() => []) : [],
    api.get(`/updates/releases/${component}`, { signal }).catch(() => null),
  ]);
  const rows = new Map();
  for (const row of [...(remote?.releases ?? []), ...local]) {
    if (
      item.latest &&
      releaseOrder(row.version, item.latest) > 0 &&
      row.version !== item.installed
    ) {
      continue;
    }
    if (
      row.version.includes('-') &&
      !item.installed?.includes('-') &&
      row.version !== item.latest
    ) {
      continue;
    }
    rows.set(row.version, row);
  }
  for (const version of [item.installed, item.latest]) {
    if (version && !rows.has(version)) {
      rows.set(version, { version });
    }
  }
  return [...rows.values()].toSorted((a, b) =>
    releaseOrder(b.version, a.version)
  );
};

/** @param {{item:any}} props - Selected component */
const Published = ({ item }) => {
  const resource = useResource(
    signal => history(item, signal),
    [item.id, item.installed, item.latest]
  );
  return resource.loading
    ? html`<${SkeletonText} label="Loading release notes" />`
    : html`<${ReleaseNotes}
        releases=${resource.data ?? []}
        installed=${item.installed}
        repo=${repositories.get(item.id)}
        searchable
      />`;
};

/** @param {{item:any}} props - Component from a node's report */
export const ReleaseButton = ({ item }) => {
  const [open, setOpen] = useState(false);
  if (!repositories.has(item.id)) {
    return null;
  }
  return html`<button
      class="small ghost"
      type="button"
      aria-label=${`${item.label} release notes`}
      onClick=${() => setOpen(true)}
    >
      Release notes
    </button>
    ${open ? html`<${Modal} open wide title=${`${item.label} release notes`} onClose=${() => setOpen(false)}><${Published} item=${item} /><//>` : null}`;
};

/** @param {{version:string,since:string,onClose:()=>void}} props - Upgrade range */
const Upgrade = ({ version, since, onClose }) => {
  const resource = useResource(bundled, []);
  const releases =
    resource.data?.filter(row => releaseOrder(row.version, version) <= 0) ?? [];
  return html`<${Modal}
    open
    wide
    title=${`Vespiary ${version}`}
    onClose=${onClose}
  >
    ${resource.loading ? html`<${SkeletonText} label="Loading release notes" />` : html`<${ReleaseNotes} releases=${releases} installed=${version} since=${since} repo="ovflowd/vespiary" />`}
  <//>`;
};

/** Show the upgrade once per browser and node, skipping first visits and downgrades. */
export const UpgradeNotes = () => {
  const node = status.value?.node;
  const [previous, setPrevious] = useState('');
  useEffect(() => {
    if (!node) {
      return;
    }
    const key = `vespiary.last-version.${node.id}`;
    try {
      const last = localStorage.getItem(key);
      localStorage.setItem(key, node.version);
      setPrevious(last && releaseOrder(node.version, last) > 0 ? last : '');
    } catch {
      setPrevious('');
    }
  }, [node?.id, node?.version]);
  return previous && node
    ? html`<${Upgrade}
        version=${node.version}
        since=${previous}
        onClose=${() => setPrevious('')}
      />`
    : null;
};

/**
 * Keep history available when all nodes are current and the update table is empty.
 * @param {{nodes:any[]}} props - Latest node reports
 */
export const ReleaseBrowser = ({ nodes }) => {
  const [selected, setSelected] = useState('');
  const choices = nodes.flatMap(node =>
    (node.report?.items ?? [])
      .filter(
        (/** @type {any} */ item) => repositories.has(item.id) && item.installed
      )
      .map((/** @type {any} */ item) => ({
        label: `${node.name} · ${item.label} ${item.installed}`,
        value: `${node.id}/${item.id}`,
        item,
      }))
  );
  const current = choices.find(row => row.value === selected);
  return choices.length
    ? html`<${Card} title="Release notes">
        <div class="card-flow">
          <${SelectField}
            label="Node and component"
            options=${[{ value: '', label: 'Choose a component' }, ...choices]}
            value=${current?.value ?? ''}
            onChange=${setSelected}
          />
          ${current ? html`<${Published} key=${current.value} item=${current.item} />` : null}
        </div>
      <//>`
    : null;
};
