import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Notice } from '../../components/notice.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Snippet } from '../../components/snippet.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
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
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { unreachable } from './reach.mjs';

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

  return html`<section class="stack">
    <div class="row between">
      <h3>
        ${root.name}${path ? html` <span class="muted">/ ${path}</span>` : null}
      </h3>
      ${path ? html`<button type="button" class="small" onClick=${() => setPath(parentOf(path))}>Up</button>` : null}
    </div>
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
  </section>`;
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

  return html`<section class="stack">
    <h3>What the orchestrator may do</h3>
    <p class="muted small">
      Admins act at once here and on the CLI; these narrow what the orchestrator
      does without asking.
    </p>
    <div class="row">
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
    </div>
  </section>`;
};

/** The approvals a node's files wait on: fetches from read roots, drops. */
const FILE_APPROVAL_KINDS = new Set(['node.files.fetch', 'node.files.put']);

/** A node's `files.roots`, for a node that shares nothing yet. */
const ROOTS_SNIPPET = `files:
  roots:
    - { name: outbox, path: ~/Vespiary/Outbox, mode: outbox }
    - { name: inbox, path: ~/Vespiary/Inbox, mode: inbox }
    - { name: papers, path: ~/Documents/Papers, mode: read }`;

/**
 * The roots a node shares: mode, file size limit and whether it is usable,
 * each to browse.
 *
 * @param {{ roots: any[], open: string | null, onOpen: (name: string | null) => void }}
 * props - The roots, the one open and how to open one
 * @returns {Markup} The table
 */
const RootsTable = ({ roots, open, onOpen }) =>
  html`<${DataTable}
    caption="Shared roots"
    columns=${['Root', 'Mode', 'Largest file', 'Status', ACTIONS_COLUMN]}
  >
    ${roots.map(
      root =>
        html`<tr>
          <th scope="row">${root.name}</th>
          <td>
            <${Badge}
              tone=${MODE_TONES[root.mode]}
              title=${MODE_HINTS[/** @type {keyof typeof MODE_HINTS} */ (root.mode)]}
              >${root.mode}<//
            >
          </td>
          <td class="nowrap">${bytes(root.maxFileBytes)}</td>
          <td class="small">
            ${root.problem ? html`<span class="error">${root.problem}</span>` : 'ready'}
          </td>
          <${ActionsCell}>
            <button
              type="button"
              class="small"
              disabled=${Boolean(root.problem)}
              aria-pressed=${open === root.name ? 'true' : 'false'}
              onClick=${() => onOpen(open === root.name ? null : root.name)}
            >
              ${root.mode === 'inbox' ? 'Open' : 'Browse'}
            </button>
          <//>
        </tr>`
    )}
  <//>`;

/**
 * Who asked for an approval, for which job, and when: what the Approvals
 * page shows too, so a decision here is as informed.
 *
 * @param {{ approval: any }} props - The approval
 * @returns {Markup} The cell's content
 */
const AskedBy = ({ approval }) =>
  html`${approval.requestedBy}
    ${approval.jobId ? html` for <a href=${href(`/jobs/${approval.jobId}`)}>${approval.jobId}</a>` : null}
    <div class="muted"><${Time} at=${approval.createdAt} /></div>`;

/**
 * Approvals waiting on this node's files: fetches from read roots and drops
 * into inboxes that the orchestrator asked for. An admin decides them here or
 * on the Approvals page.
 *
 * @param {{ node: any }} props - The node
 * @returns {Markup} The list, or nothing while none waits
 */
const PendingFiles = ({ node }) => {
  const pending = useResource(
    signal => api.get('/approvals?state=pending', { signal }),
    [],
    { events: ['approval.*'] }
  );
  /** @type {any[]} */
  const waiting = (pending.data?.approvals ?? []).filter(
    (/** @type {any} */ approval) =>
      FILE_APPROVAL_KINDS.has(approval.kind) &&
      approval.detail?.node === node.id
  );

  if (waiting.length === 0) {
    return null;
  }

  /**
   * Approves or denies one approval and reloads.
   *
   * @param {any} approval - The approval
   * @param {'approve' | 'deny'} decision - The decision
   * @returns {Promise<void>}
   */
  const decide = async (approval, decision) => {
    const ref = encodeURIComponent(approval.ref);

    await (decision === 'approve'
      ? api.post(`/approvals/${ref}/approve`, {})
      : api.post(`/approvals/${ref}/deny`, {}));
    toast(decision === 'approve' ? 'Approved.' : 'Denied.', 'ok');
    await pending.reload();
  };

  return html`<section class="stack">
    <h3>Waiting for approval</h3>
    <${DataTable}
      caption="Pending writes and fetches"
      columns=${['What', 'Asked by', ACTIONS_COLUMN]}
    >
      ${waiting.map(
        approval =>
          html`<tr>
            <td class="small">${approval.summary}</td>
            <td class="small"><${AskedBy} approval=${approval} /></td>
            <${ActionsCell}>
              <${ActionButton}
                class="small primary"
                onClick=${() => decide(approval, 'approve')}
                >Approve<//
              >
              <${ActionButton}
                class="small danger"
                onClick=${() => decide(approval, 'deny')}
                >Deny<//
              >
            <//>
          </tr>`
      )}
    <//>
    <p class="muted small">
      Also on the <a href=${href('/approvals')}>Approvals</a> page.
    </p>
  </section>`;
};

/**
 * What a node shares: its roots and budgets, the primary's narrowing, a
 * browser for the root picked, and the approvals its files wait on.
 *
 * @param {{ node: any }} props - The node (a /cluster/status entry)
 * @returns {Markup} The share
 */
const NodeShare = ({ node }) => {
  const share = useResource(
    signal =>
      api.get(`/nodes/${encodeURIComponent(node.id)}/files`, { signal }),
    [node.id]
  );
  const [open, setOpen] = useState(/** @type {string | null} */ (null));
  const manifest = share.data?.manifest ?? null;
  /** @type {any[]} */
  const roots = manifest?.roots ?? [];
  const picked = roots.find(root => root.name === open);

  if (share.loading) {
    return html`<${Loading} />`;
  }

  if (!manifest) {
    return html`<${ErrorNotice} error=${share.error} retry=${share.reload} />`;
  }

  return html`<div class="card-flow">
    <p class="muted small">
      ${node.name} (${manifest.platform}) shares what its own config names: the
      primary can narrow it, never widen it. Today: ${bytes(manifest.usedToday)}
      of ${bytes(manifest.limits.maxBytesPerDay)} moved, inbox quota
      ${bytes(manifest.limits.inboxQuotaBytes)}.
    </p>
    ${
      roots.length === 0
        ? html`<p class="muted small">
            No roots: name some under <code>files.roots</code> in its config.
          </p>`
        : html`<${RootsTable} roots=${roots} open=${open} onOpen=${setOpen} />`
    }
    ${picked ? html`<${RootBrowser} key=${picked.name} node=${node} root=${picked} />` : null}
    <${PolicyControls}
      node=${{ ...node, policy: share.data.policy }}
      reload=${share.reload}
    />
    <${PendingFiles} node=${node} />
  </div>`;
};

/**
 * How to make a node share files: switch on its Files capability, and name
 * the folders in its own config, which only someone on that machine can do.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload of the page
 * @returns {Markup} The steps
 */
const FilesOff = ({ node, reload }) => {
  const supported = (node.supported ?? []).includes('files');

  /** Switches the capability on and reloads the page. */
  const enable = async () => {
    await api.patch(`/nodes/${encodeURIComponent(node.id)}/capabilities`, {
      enable: ['files'],
    });
    toast(`${node.name}: files on.`, 'ok');
    await reload();
  };

  if (!supported) {
    return html`<${Notice} tone="info"
      >${node.name} runs on ${node.platform ?? 'a platform'} that cannot share
      files.<//
    >`;
  }

  return html`<div class="card-flow">
    <p>${node.name} shares no folders. To share some:</p>
    <ol class="guide">
      <li>
        On ${node.name}, name the folders in its own
        <code>config.yaml</code>, each with a mode (<code>outbox</code>,
        <code>inbox</code> or <code>read</code>), and restart it:
        <${Snippet} text=${ROOTS_SNIPPET} label="Copy config" />
      </li>
      <li>
        Switch on its Files capability:
        <div class="row">
          <${ActionButton} class="small primary" onClick=${enable}
            >Switch Files on<//
          >
        </div>
      </li>
    </ol>
    <${CliHint}
      cli=${`vespiary nodes capabilities ${node.id} --enable files`}
    />
  </div>`;
};

/**
 * The folders one node shares through the primary, or how to start sharing.
 * A satellite is reached over its tunnel. One that is offline, or a member,
 * which only its own dashboard reaches, says so, with the approvals its files
 * wait on, which are decided here all the same.
 *
 * @param {{ node: any, selfId: string | undefined, reload: () => Promise<void> }}
 * props - The node (a /cluster/status entry), the node serving the dashboard
 * and a reload of the page
 * @returns {Markup} The dialog's content
 */
export const NodeFiles = ({ node, selfId, reload }) => {
  if (!(node.capabilities ?? []).includes('files')) {
    return html`<${FilesOff} node=${node} reload=${reload} />`;
  }

  const away = unreachable(node, selfId);

  return html`<div class="card-flow">
    ${
      away
        ? html`<${Notice} tone="info">${away}<//>
            <${PendingFiles} node=${node} />`
        : html`<${NodeShare} node=${node} />`
    }
    <${CliHint} cli=${`vespiary nodes files ls ${node.name} <root>`} />
  </div>`;
};
