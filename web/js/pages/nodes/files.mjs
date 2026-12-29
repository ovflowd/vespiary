import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { decideApproval } from '../../components/decide-approval.mjs';
import { Icon } from '../../components/icons.mjs';
import { Markdown } from '../../components/markdown.mjs';
import { Notice } from '../../components/notice.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { SetupSteps } from '../../components/setup-steps.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { Snippet } from '../../components/snippet.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { API_BASE } from '../../lib/constants.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { PolicyControls } from './files-policy.mjs';
import { dropMessage, HeldFiles, QueuedDrops } from './files-waiting.mjs';
import { unreachable } from './reach.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** What each mode of a shared folder is for.
 * @type {Record<string, { name: string, hint: string }>} */
const MODES = {
  read: { name: 'Read only', hint: 'Vespiary can list and read its files.' },
  outbox: { name: 'Outbox', hint: 'Files the node leaves for Vespiary.' },
  inbox: {
    name: 'Inbox',
    hint: 'New files from Vespiary, which the node can hold until someone there accepts them.',
  },
};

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
  `${API_BASE}/nodes/${encodeURIComponent(nodeId)}/files/content?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`;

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

      toast(dropMessage(node, landed), 'ok');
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
      ${path ? html`<button type="button" class="small" onClick=${() => setPath(parentOf(path))}><${Icon} name="up" />Up</button>` : null}
    </div>
    <${ErrorNotice} error=${listing.error} retry=${listing.reload} />
    <${DataTable}
      busy=${listing.loading}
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

/** The approvals a node's files wait on: fetches from read roots, drops. */
const FILE_APPROVAL_KINDS = new Set(['node.files.fetch', 'node.files.put']);

/** A node's `files.roots`, for a node that shares nothing yet. */
const ROOTS_SNIPPET = `files:
  roots:
    - name: outbox
      path: ~/Vespiary/Outbox
      mode: outbox
    - name: inbox
      path: ~/Vespiary/Inbox
      mode: inbox
    - name: papers
      path: ~/Papers
      mode: read`;

/**
 * The folders a node shares: what each is for, its file size limit and what
 * is wrong with it, each to browse.
 *
 * @param {{ roots: any[], open: string | null, onOpen: (name: string | null) => void }}
 * props - The roots, the one open and how to open one
 * @returns {Markup} The table
 */
const RootsTable = ({ roots, open, onOpen }) =>
  html`<${DataTable}
    class="table-wrap stacked-table"
    caption="Shared folders"
    columns=${['Folder', 'What it is for', 'Largest file', ACTIONS_COLUMN]}
  >
    ${roots.map(
      root =>
        html`<tr>
          <th scope="row">${root.name}</th>
          <td>
            <div>
              ${MODES[root.mode]?.name ?? root.mode}
              <div class="muted small">${MODES[root.mode]?.hint}</div>
              ${root.problem ? html`<div class="error small">Unavailable: ${root.problem}</div>` : null}
            </div>
          </td>
          <td data-label="Largest file" class="nowrap">
            ${bytes(root.maxFileBytes)}
          </td>
          <${ActionsCell}>
            <button
              type="button"
              class="small"
              disabled=${Boolean(root.problem)}
              aria-expanded=${open === root.name ? 'true' : 'false'}
              aria-label=${`${root.mode === 'inbox' ? 'Open' : 'Browse'} ${root.name}`}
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
  html`<${UserLink}
      actor=${approval.requestedBy}
      displayOnly=${approval.kind === 'request'}
      personId=${approval.requesterPersonId}
    />
    ${approval.jobId ? html` for <a href=${href(jobPath(approval.jobId))}>${approval.jobId}</a>` : null}
    <div class="muted"><${Time} at=${approval.createdAt} /></div>`;

/** What answers a waiting write or fetch; dismissing approves nothing.
 * @type {['approve'|'deny'|'dismiss', string, string|null, string][]} */
const ANSWERS = [
  ['approve', 'primary', 'check', 'Approve'],
  ['deny', 'danger', 'close', 'Deny'],
  ['dismiss', 'ghost', null, 'Dismiss'],
];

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
    signal => api.get('/approvals?view=summary&state=pending', { signal }),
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
   * Asks as the Approvals page does, then decides one approval and reloads.
   *
   * @param {any} approval - The approval
   * @param {'approve' | 'deny' | 'dismiss'} decision - The decision
   * @returns {Promise<void>}
   */
  const decide = async (approval, decision) => {
    const decided = await decideApproval(approval, decision);
    if (decided) {
      await pending.reload();
    }
  };

  return html`<section class="stack">
    <h3>Waiting for approval</h3>
    <${DataTable}
      caption="Pending writes and fetches"
      columns=${['What', 'Asked by', ACTIONS_COLUMN]}
    >
      ${waiting.map(
        approval =>
          html`<tr key=${approval.ref}>
            <td class="small">
              <${Markdown}
                source=${approval.summary}
                mode="inline"
                variant="compact"
              />
            </td>
            <td class="small"><${AskedBy} approval=${approval} /></td>
            <${ActionsCell}>
              ${ANSWERS.filter(
                ([decision]) => approval.may?.[decision] ?? true
              ).map(
                ([decision, look, icon, label]) =>
                  html`<${ActionButton}
                    class=${`small ${look}`}
                    opensDialog
                    onClick=${() => decide(approval, decision)}
                    >${icon && html`<${Icon} name=${icon} />`}${label}<//
                  >`
              )}
            <//>
          </tr>`
      )}
    <//>
    <p class="muted small">
      You can also decide these on the
      <a href=${href('/approvals')}>Approvals</a> page.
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
    return html`<${SkeletonRow} />`;
  }

  if (!manifest) {
    return html`<${ErrorNotice} error=${share.error} retry=${share.reload} />`;
  }

  return html`<div class="card-flow">
    <p class="muted small">
      ${node.name} (${manifest.platform}) shares the folders named in its own
      config. The primary can narrow that, never widen it. Moved today:
      ${bytes(manifest.usedToday)} of ${bytes(manifest.limits.maxBytesPerDay)}.
      Inbox quota: ${bytes(manifest.limits.inboxQuotaBytes)}.
    </p>
    ${
      roots.length === 0
        ? html`<p class="muted small">
            No shared roots. Add them under <code>files.roots</code> in its
            config.
          </p>`
        : html`<${RootsTable} roots=${roots} open=${open} onOpen=${setOpen} />`
    }
    ${picked ? html`<${RootBrowser} key=${picked.name} node=${node} root=${picked} />` : null}
    <${PolicyControls}
      node=${{ ...node, policy: share.data.policy }}
      reload=${share.reload}
    />
    <${PendingFiles} node=${node} />
    <${QueuedDrops} node=${node} />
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

  const [error, setError] = useState('');

  /** Keeps failures beside the switch so the owner can retry in the dialog. */
  const enable = async () => {
    setError('');
    try {
      await api.patch(`/nodes/${encodeURIComponent(node.id)}/capabilities`, {
        enable: ['files'],
      });
      await reload();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not switch Files on.'
      );
    }
  };

  if (!supported) {
    return html`<${Notice} tone="info"
      >${node.name} can't share files on ${node.platform ?? 'its platform'}.<//
    >`;
  }

  return html`<div class="card-flow">
    <p class="small">${node.name} shares no folders.</p>
    <${SetupSteps}
      steps=${[
        {
          title: 'Name the folders',
          description: html`On ${node.name}, add each folder to
            <code>config.yaml</code> with a mode (<code>outbox</code>,
            <code>inbox</code> or <code>read</code>). Then restart the node.`,
          content: html`<${Snippet}
            filename="config.yaml"
            text=${ROOTS_SNIPPET}
            label="Copy config"
          />`,
        },
        {
          title: 'Switch on Files',
          description: `Allow Vespiary to access the folders you named on ${node.name}.`,
          content: html`<${ActionButton} class="primary" onClick=${enable}>
              <${Icon} name="folder-open" />Switch Files on
            <//>
            ${error ? html`<${Notice} tone="danger" role="alert">${error}<//>` : null}`,
        },
      ]}
    />
  </div>`;
};

/**
 * The folders one node shares through the primary, or how to start sharing.
 * A satellite is reached over its tunnel. One that is offline, or a member,
 * which only its own dashboard reaches, says so, with the approvals its files
 * wait on, which are decided here all the same, and the drops queued for it.
 * The node serving the dashboard also shows what it holds for its person.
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
    <p class="small files-enabled" role="status">
      <${Icon} name="check" /> File sharing is on
    </p>
    ${
      away
        ? html`<${Notice} tone="info">${away}<//>
            <${PendingFiles} node=${node} />
            <${QueuedDrops} node=${node} />`
        : html`<${NodeShare} node=${node} />`
    }
    ${node.id === selfId ? html`<${HeldFiles} node=${node} />` : null}
  </div>`;
};
