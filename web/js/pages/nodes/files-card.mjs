import { useState } from 'preact/hooks';

import {
  Badge,
  Card,
  CliHint,
  DataTable,
  ErrorNotice,
  Loading,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @type {Record<string, Tone>} */
const MODE_TONES = { read: 'neutral', outbox: 'ok', inbox: 'warn' };

/** What each mode lets the primary do, for the badges' titles. */
const MODE_HINTS = {
  read: 'List and fetch; the orchestrator asks a human before each fetch',
  outbox: 'Files the node drops for Vespiary; fetched without asking',
  inbox: 'New files from Vespiary only; every drop is approved',
};

const POLICY_CHOICES = /** @type {const} */ ([
  ['outboxFetch', 'Outbox fetches', ['auto', 'ask', 'deny']],
  ['readFetch', 'Read-root fetches', ['ask', 'deny']],
  ['writes', 'Drops', ['ask', 'deny']],
]);

/**
 * The parent of a relative path.
 *
 * @param {string} path - The path, `/`-separated
 * @returns {string} Its folder, empty at the root
 */
const parentOf = path => path.split('/').slice(0, -1).join('/');

/**
 * The download link of a file on a node: the primary fetches it over the
 * node's tunnel and hands it over as an attachment.
 *
 * @param {string} nodeId - The node
 * @param {string} root - The root
 * @param {string} path - The file
 * @returns {string} The URL
 */
const contentUrl = (nodeId, root, path) =>
  `/api/v1/nodes/${encodeURIComponent(nodeId)}/files/content?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`;

/**
 * Drops a picked file into a node's inbox root.
 *
 * @param {{ node: any, root: string, done: () => void }} props - The node,
 * the inbox and what to run after a drop
 * @returns {Markup} The file input
 */
const DropFile = ({ node, root, done }) => {
  const [busy, setBusy] = useState(false);

  /**
   * Uploads the picked file.
   *
   * @param {Event} event - The change event
   * @returns {Promise<void>}
   */
  const upload = async event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    const file = input.files?.[0];

    if (!file) {
      return;
    }

    setBusy(true);

    try {
      const landed = await api.put(
        `/nodes/${encodeURIComponent(node.id)}/files/content?root=${encodeURIComponent(root)}&name=${encodeURIComponent(file.name)}`,
        file
      );

      toast(`Dropped ${landed.name} on ${node.name}.`, 'ok');
      done();
    } catch (error) {
      toastError(error);
    } finally {
      input.value = '';
      setBusy(false);
    }
  };

  return html`<label class="small">
    Drop a file into ${root}
    <input type="file" disabled=${busy} onChange=${upload} />
  </label>`;
};

/**
 * The name cell of an entry: folders open, files of readable roots download,
 * anything else is plain text.
 *
 * @param {{ node: any, root: any, entry: any, open: (path: string) => void }}
 * props - The node, the root, the entry and how to open a folder
 * @returns {Markup} The cell's content
 */
const EntryName = ({ node, root, entry, open }) => {
  const name = entry.path.split('/').at(-1);

  if (entry.type === 'dir') {
    return html`<button class="ghost small" onClick=${() => open(entry.path)}>
      ${name}/
    </button>`;
  }

  if (entry.type === 'file' && root.mode !== 'inbox') {
    return html`<a href=${contentUrl(node.id, root.name, entry.path)} download
      >${name}</a
    >`;
  }

  return html`<span>${name}</span>`;
};

/**
 * One folder of a root: its entries, folders to open and files to download.
 *
 * @param {{ node: any, root: any }} props - The node and the root
 * @returns {Markup} The browser
 */
const RootBrowser = ({ node, root }) => {
  const [path, setPath] = useState('');
  const listing = useResource(
    signal =>
      api.get(
        `/nodes/${encodeURIComponent(node.id)}/files/ls?root=${encodeURIComponent(root.name)}&path=${encodeURIComponent(path)}`,
        { signal }
      ),
    [node.id, root.name, path]
  );
  /** @type {any[]} */
  const entries = listing.data?.entries ?? [];

  return html`<div>
    <p class="small">
      <code>${root.name}:${path || '.'}</code>
      ${path ? html` <button class="small" onClick=${() => setPath(parentOf(path))}>Up</button>` : null}
    </p>
    <${ErrorNotice} error=${listing.error} retry=${listing.reload} />
    ${listing.loading ? html`<${Loading} />` : null}
    <${DataTable}
      caption=${`Files in ${root.name}`}
      columns=${['Name', 'Size', 'Modified']}
    >
      ${entries.map(
        entry =>
          html`<tr>
            <td>
              <${EntryName}
                node=${node}
                root=${root}
                entry=${entry}
                open=${setPath}
              />
            </td>
            <td class="nowrap">
              ${entry.type === 'file' ? bytes(entry.size) : ''}
            </td>
            <td class="nowrap"><${Time} at=${entry.mtime} /></td>
          </tr>`
      )}
    <//>
    ${root.mode === 'inbox' ? html`<${DropFile} node=${node} root=${root.name} done=${listing.reload} />` : null}
  </div>`;
};

/**
 * The primary's narrowing of one node: how fetches and drops go. The node's
 * own config stays the ceiling, so nothing here can widen it.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The selects
 */
const PolicyControls = ({ node, reload }) => {
  /**
   * Saves one policy field.
   *
   * @param {string} key - The field
   * @param {string} value - Its new value
   * @returns {Promise<void>}
   */
  const save = async (key, value) => {
    try {
      await api.patch(`/nodes/${encodeURIComponent(node.id)}/files/policy`, {
        [key]: value,
      });
      toast(`${node.name}: ${key} is ${value}.`, 'ok');
      await reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<div class="row">
    ${POLICY_CHOICES.map(
      ([key, label, values]) =>
        html`<label class="small"
          >${label}
          <select
            value=${node.policy[key]}
            onChange=${(/** @type {Event} */ event) =>
              void save(
                key,
                /** @type {HTMLSelectElement} */ (event.currentTarget).value
              )}
          >
            ${values.map(value => html`<option value=${value}>${value}</option>`)}
          </select></label
        >`
    )}
  </div>`;
};

/**
 * One node that shares files: its roots, its policy and a browser for the
 * root picked.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The section
 */
const NodeShare = ({ node, reload }) => {
  const [open, setOpen] = useState(/** @type {string | null} */ (null));
  /** @type {any[]} */
  const roots = node.manifest?.roots ?? [];
  const picked = roots.find(root => root.name === open);

  return html`<section>
    <h3>
      ${node.name} <span class="muted small">${node.platform ?? ''}</span>
    </h3>
    ${
      node.manifest
        ? null
        : html`<p class="muted small">
            Unreachable: ${node.error}. Last seen
            <${Time} at=${node.lastSeenAt} />.
          </p>`
    }
    <div class="row">
      ${roots.map(
        root =>
          html`<button
            class="small"
            disabled=${Boolean(root.problem)}
            title=${root.problem ?? MODE_HINTS[/** @type {keyof typeof MODE_HINTS} */ (root.mode)]}
            onClick=${() => setOpen(root.name === open ? null : root.name)}
          >
            ${root.name}
            <${Badge} tone=${MODE_TONES[root.mode]}>${root.mode}<//>
          </button>`
      )}
    </div>
    <${PolicyControls} node=${node} reload=${reload} />
    ${picked ? html`<${RootBrowser} key=${picked.name} node=${node} root=${picked} />` : null}
  </section>`;
};

/**
 * Folders nodes share through the primary: browse, download, drop into
 * inboxes and narrow what the orchestrator may do.
 *
 * @returns {Markup} The card
 */
export const FilesCard = () => {
  const shares = useResource(signal => api.get('/nodes/files', { signal }), []);
  /** @type {any[]} */
  const nodes = shares.data?.nodes ?? [];

  return html`<${Card} title="Shared files">
    <${ErrorNotice} error=${shares.error} retry=${shares.reload} />
    ${shares.loading ? html`<${Loading} />` : null}
    ${
      !shares.loading && nodes.length === 0
        ? html`<p class="muted small">
            No node shares files. Name folders under <code>files.roots</code> in
            a node's config, then switch on its Files capability above.
          </p>`
        : nodes.map(
            node =>
              html`<${NodeShare}
                key=${node.id}
                node=${node}
                reload=${shares.reload}
              />`
          )
    }
    <${CliHint} cli="vespiary nodes files list" />
  <//>`;
};
