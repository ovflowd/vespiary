import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { RELEASES_URL } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import {
  parseChangelog,
  releaseOrder,
  updateReleases,
  upstreamVersion,
} from '../lib/release-notes.mjs';
import { status } from '../lib/status.mjs';
import { hasReleaseNotes } from '../lib/updates.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { Modal } from './dialog.mjs';
import { ReleaseNotes } from './release-notes.mjs';
import { SkeletonText } from './skeleton.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';

const repositories = new Map([
  ['vespiary', 'ovflowd/vespiary'],
  ['agent:codex', 'openai/codex'],
  ['agent:claude', 'anthropics/claude-code'],
]);

/** @import { Release } from '../lib/release-notes.mjs' */
/** @import { Markup } from '../types.d.ts' */
/**
 * The installed changelog is also available without upstream access.
 * @param {AbortSignal} signal - Cancel on navigation
 * @returns {Promise<{ url: string; version: string; date?: string | null; notes?: string | null }[]>} The installed changelog is also available without upstream access.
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

const changelogs = new Map([
  ['system:node', 'https://github.com/nodejs/node/blob/main/CHANGELOG.md'],
  [
    'system:git',
    'https://github.com/git/git/tree/master/Documentation/RelNotes',
  ],
  ['system:tmux', 'https://github.com/tmux/tmux/blob/master/CHANGES'],
  ['system:bubblewrap', 'https://github.com/containers/bubblewrap/releases'],
  ['system:openssh', 'https://www.openssh.com/releasenotes.html'],
  ['system:docker', 'https://docs.docker.com/engine/release-notes/'],
  ['system:ollama', 'https://github.com/ollama/ollama/releases'],
]);

/**
 * Keep bundled notes usable when the daemon cannot be reached.
 * @param {any} item - Selected update
 * @param {AbortSignal} signal - Cancel when closed
 * @returns {Promise<Release[]>} Keep bundled notes usable when the daemon cannot be reached.
 */
const history = async (item, signal) => {
  const component = item.id.replace(/^agent:/, '');
  const [local, remote] = await Promise.all([
    component === 'vespiary' ? bundled(signal).catch(() => []) : [],
    api.get(`/updates/releases/${component}`, { signal }).catch(() => null),
  ]);
  const releases = updateReleases(
    [...(remote?.releases ?? []), ...local],
    upstreamVersion(item, item.installed),
    upstreamVersion(item, item.latest)
  );
  if (!remote && !releases.length) {
    throw new Error('Could not load release notes.');
  }
  return releases;
};

/**
 * @param {{item:any,repo:string}} props - Selected component
 * @returns {Markup} Markup for “Loading release notes”.
 */
const Published = ({ item, repo }) => {
  const resource = useResource(
    signal => history(item, signal),
    [item.id, item.installed, item.latest]
  );
  if (resource.error) {
    return html`<${ErrorNotice}
      error=${resource.error}
      retry=${resource.reload}
    />`;
  }
  const releases = resource.data ?? [];
  return resource.loading
    ? html`<${SkeletonText} label="Loading release notes" />`
    : html`<${ReleaseNotes}
        releases=${releases}
        installed=${upstreamVersion(item, item.installed)}
        repo=${repo}
        searchable=${releases.length > 1 || (releases[0]?.notes?.length ?? 0) > 600}
      />`;
};

/**
 * @param {{item:any}} props - Component from a node's report
 * @returns {Markup} Markup for the icon button, or no content when hidden.
 */
export const ReleaseButton = ({ item }) => {
  const [open, setOpen] = useState(false);
  if (!hasReleaseNotes(item)) {
    return null;
  }
  const repo = repositories.get(item.id);
  const url = repo
    ? `https://github.com/${repo}/releases`
    : changelogs.get(item.id);
  const versions = [...new Set([item.installed, item.latest])].filter(Boolean);
  return html`<${IconButton}
      icon="logs"
      label=${`${item.label} release notes`}
      tooltip="Release notes"
      description=${null}
      aria-haspopup="dialog"
      onClick=${() => setOpen(true)}
    />
    <${Modal}
      open=${open}
      wide
      class="release-dialog"
      title=${`${item.label} release notes`}
      onClose=${() => setOpen(false)}
    >
      <div class="row">
        <strong>${versions.join(' → ')}</strong>
        ${url ? html`<a href=${url} target="_blank" rel="noopener noreferrer">Upstream changelog</a>` : null}
      </div>
      ${repo ? html`<${Published} key=${item.id + item.installed + item.latest} item=${item} repo=${repo} />` : html`<p class="muted" role="status">No release notes supplied.</p>`}
    <//>`;
};

/**
 * @param {{version:string,since:string,onClose:()=>void}} props - Upgrade range
 * @returns {Markup} Markup for “Loading release notes”.
 */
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

/**
 * Show the upgrade once per browser and node, skipping first visits and downgrades.
 * @returns {Markup} Markup for the upgrade, or no content when hidden.
 */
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
