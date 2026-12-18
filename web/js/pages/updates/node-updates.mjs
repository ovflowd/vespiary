import {
  AdvisoryCheckFailed,
  AdvisoryList,
  SecurityBadge,
} from '../../components/advisories.mjs';
import { ActionButton, CopyButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { Badge, Card, DataTable, Time } from '../../components/ui.mjs';
import {
  advisoryError,
  hasFixableAdvisories,
  pendingFixNote,
  securityFirst,
  securityItems,
} from '../../lib/advisories.mjs';
import { api } from '../../lib/api.mjs';
import { approvalPath } from '../../lib/approvals.mjs';
import { DASH } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  aheadOfRelease,
  hasSystemPackages,
  listedItems,
  SYSTEM_NODE_TARGET,
  SYSTEM_PACKAGES_TARGET,
  uncheckedItems,
} from '../../lib/updates.mjs';
import { SystemSection } from './system-updates.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @type {Record<string, Tone>} */
const STATE_TONES = {
  current: 'ok',
  outdated: 'warn',
  missing: 'danger',
  unknown: 'neutral',
};

/** @type {Record<string, string>} */
const STATE_LABELS = {
  current: 'up to date',
  outdated: 'update available',
  missing: 'not installed',
  unknown: 'latest unknown',
};

/** @type {Record<string, string>} */
const REQUEST_STATES = {
  approval: 'waiting for approval',
  queued: 'queued',
  draining: 'waiting for the node to drain',
  waiting: 'waiting for jobs to finish',
  running: 'installing',
};

/**
 * Asks a node to update an agent CLI, or Node.js once approved, after the
 * owner typed its id. The dashboard always waits for jobs that use it
 * (after-drain), so an update never breaks a running job.
 *
 * @param {any} node - The node row
 * @param {any} item - The CLI
 * @returns {Promise<boolean>} False when the owner backed out
 */
const requestUpdate = async (node, item) => {
  const helper = item.id === SYSTEM_NODE_TARGET;
  const ok = await confirmAction({
    title: `Update ${item.label} on ${node.name}?`,
    body: helper
      ? `Vespiary files an approval for Node.js ${item.latest}. Once someone approves it, ${node.name} stops taking new jobs, waits for its jobs to finish, installs the release from nodejs.org and takes jobs again. The daemon runs it after a restart.`
      : `${node.name} stops taking new jobs, waits for jobs that use ${item.label} to finish, installs ${item.latest ?? 'the latest version'} and takes jobs again.`,
    confirmLabel: helper ? 'Ask for approval' : 'Update',
    danger: true,
    typed: item.id,
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/updates/apply', {
    node: node.id,
    target: item.id,
    version: item.latest ?? undefined,
    mode: 'after-drain',
    confirm: item.id,
  });
  const approval = result.request.approval;
  toast(
    approval
      ? `Approve ${approval.ref} on Approvals to update ${item.label} on ${node.name}.`
      : `${item.label} will update on ${node.name}.`,
    'ok'
  );

  return true;
};

/**
 * The action of one component: the daemon's own update, the command to run
 * by hand, or nothing when it is up to date.
 *
 * @param {{ node: any, item: any, busy: boolean, reload: () => Promise<void> }}
 * props - The node, the component, whether an update is pending there, and a
 * reload
 * @returns {Markup} The cell's content
 */
const ItemAction = ({ node, item, busy, reload }) => {
  const pending = pendingFixNote(item);

  if (pending) {
    return html`<div class="muted small">${pending}</div>`;
  }

  // A current system package with a fixable advisory still shows its
  // command: apt's lists may only be stale.
  if (
    item.state === 'current' &&
    !item.restartPending &&
    !hasFixableAdvisories(item)
  ) {
    return null;
  }

  if (item.applicable && item.state === 'outdated' && !item.restartPending) {
    /** Asks for the update and reloads once it is queued. */
    const update = async () => {
      const done = await requestUpdate(node, item);
      if (done) {
        await reload();
      }
    };

    return html`<${ActionButton}
      class="small primary"
      disabled=${busy}
      title=${busy ? 'An update is already pending on this node' : undefined}
      onClick=${update}
      ><${Icon} name="updates" />Update<//
    >`;
  }

  if (!item.command) {
    return null;
  }

  // .prose lets the long apt or git line wrap inside its cell instead of
  // widening the table.
  return html`<div class="stack">
    <code class="small prose">${item.command}</code>
    <div><${CopyButton} text=${item.command} label="Copy command" /></div>
  </div>`;
};

/**
 * The status badge of a component, a Vespiary prerelease ahead of every
 * release included, with its note below.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The badge and note
 */
const ItemStatus = ({ item }) => {
  const ahead = aheadOfRelease(item);

  return html`<${Badge}
      tone=${ahead ? 'info' : (STATE_TONES[item.state] ?? 'neutral')}
      >${ahead ? 'pre-release' : (STATE_LABELS[item.state] ?? item.state)}<//
    >
    ${item.restartPending ? html` <${Badge} tone="info">restart pending<//>` : null}
    <${SecurityBadge} item=${item} />
    ${item.note ? html`<div class="muted small">${item.note}</div>` : null}
    <${AdvisoryList} item=${item} />`;
};

/**
 * One component with an update, and what to do about it.
 *
 * @param {{ node: any, item: any, busy: boolean, reload: () => Promise<void> }}
 * props - The node, the component, whether an update is pending, and a
 * reload
 * @returns {Markup} The row
 */
const UpdateRow = ({ node, item, busy, reload }) =>
  html`<tr>
    <th scope="row">
      ${item.label} <${SecurityBadge} item=${item} />
      ${item.source ? html`<div class="muted small">${item.source}</div>` : null}
    </th>
    <td class="nowrap">
      ${item.state === 'missing' ? STATE_LABELS.missing : (item.installed ?? DASH)}
    </td>
    <td class="nowrap">${item.latest ?? DASH}</td>
    <td>
      <${ItemAction} node=${node} item=${item} busy=${busy} reload=${reload} />
      ${item.note ? html`<div class="muted small">${item.note}</div>` : null}
      <${AdvisoryList} item=${item} />
    </td>
  </tr>`;

/**
 * One component with its installed and latest versions, where the latest
 * came from and its status.
 *
 * @param {{ item: any }} props - The component
 * @returns {Markup} The row
 */
const InfoRow = ({ item }) =>
  html`<tr>
    <th scope="row">${item.label}</th>
    <td class="nowrap">${item.installed ?? DASH}</td>
    <td class="nowrap">${item.latest ?? DASH}</td>
    <td class="small">${item.source ?? DASH}</td>
    <td><${ItemStatus} item=${item} /></td>
  </tr>`;

/**
 * The pending update of a node, with a cancel button until it installs.
 * Another node's request is only marked when cancelled, and shows as
 * cancelling until that node lets go of it.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The notice, or nothing
 */
const PendingRequest = ({ node, reload }) => {
  const request = node.request;
  if (!request) {
    return null;
  }

  /** Cancels the request and reloads. */
  const cancel = async () => {
    const result = await api.del(
      `/updates/requests/${encodeURIComponent(node.id)}`
    );
    toast(
      result?.cancelling
        ? `Asked ${node.name} to cancel. It stays drained until it confirms.`
        : `Update on ${node.name} cancelled.`,
      'ok'
    );
    await reload();
  };
  // A request that waits for its approval names it in its detail, and the
  // link below opens it.
  const detail = request.state === 'approval' ? null : request.detail;
  const state = request.cancelling
    ? 'cancelling, waiting for the node to confirm'
    : `${REQUEST_STATES[request.state] ?? request.state}${detail ? ` (${detail})` : ''}`;
  const cancellable = request.state !== 'running' && !request.cancelling;
  const what = request.packages
    ? `System packages (${request.packages.map((/** @type {any} */ entry) => entry.name).join(', ')})`
    : `${request.target} ${request.version}`;

  // Not a live region: the detail changes while it waits and the page
  // reloads every few seconds, so screen readers would repeat it; the toasts
  // announce what the owner did.
  return html`<${Notice} tone="warn" class="row between">
    <span>
      <strong>${what}:</strong> ${state}${
        request.state === 'approval' && request.approval
          ? html`.
              <a href=${href(approvalPath(request.approval.ref))}
                >Open the approval</a
              >`
          : null
      }
    </span>
    ${cancellable ? html`<${ActionButton} class="small" onClick=${cancel}><${Icon} name="stop" />Cancel<//>` : null}
  <//>`;
};

/**
 * The outcome of the last update on a node.
 *
 * @param {{ last: any }} props - The outcome, or null
 * @returns {Markup} The notice, or nothing
 */
const LastResult = ({ last }) => {
  if (!last) {
    return null;
  }

  const text =
    last.target === SYSTEM_PACKAGES_TARGET
      ? `system packages: ${last.note ?? 'no change'}`
      : `${last.target}: ${last.from ?? '?'} → ${last.to ?? '?'}`;
  const note = last.target === SYSTEM_PACKAGES_TARGET ? null : last.note;

  // Not a live region: its relative time changes on every reload, and screen
  // readers would read it out again each time.
  return html`<${Notice}
    tone=${last.ok ? 'ok' : 'danger'}
    title=${`Last update ${last.ok ? 'done' : 'failed'}`}
  >
    (<${Time} at=${last.at} />):
    ${text}${last.error ? html`<p class="small">${last.error}</p>` : null}${note ? html`<p class="small">${note}</p>` : null}
  <//>`;
};

/**
 * Asks a node to check now (this one) or on its next round (another).
 *
 * @param {any} node - The node row of GET /updates
 * @returns {Promise<{ queued: boolean }>} Whether it checks later
 */
export const requestCheck = async node => {
  const result = await api.post('/updates/check', { node: node.id });

  return { queued: Boolean(result.queued) };
};

/**
 * Checks a node now (this one) or on its next round (another), and says so.
 *
 * @param {any} node - The node row of GET /updates
 * @returns {Promise<void>}
 */
export const checkNode = async node => {
  const { queued } = await requestCheck(node);

  toast(
    queued
      ? `${node.name} checks on its next round.`
      : `Checked ${node.name} for updates.`,
    'ok'
  );
};

/**
 * The components whose latest version could not be told, which may be out of
 * date, so no node with one is called up to date.
 *
 * @param {{ nodes: any[], where?: Markup }} props - The rows of GET /updates,
 * and where to read why
 * @returns {Markup} The line, or nothing
 */
export const UncheckedLine = ({ nodes, where = 'See Info for the reason' }) => {
  const names = nodes.flatMap(node =>
    uncheckedItems(node).map(item =>
      nodes.length > 1 ? `${item.label} on ${node.name}` : item.label
    )
  );

  return names.length > 0
    ? html`<p class="muted small">
        Could not check the latest version of ${names.join(', ')}. ${where}.
      </p>`
    : null;
};

/**
 * When a node last checked, and how often a satellite reports.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The line
 */
export const CheckedLine = ({ node }) =>
  html`<p class="muted small">
    ${node.report ? html`Checked <${Time} at=${node.report.checkedAt} />.` : 'Not checked yet.'}
    ${node.role === 'satellite' ? ' Satellites report every 30 seconds.' : ''}
  </p>`;

/**
 * What can be updated on one node: its pending and last update, and each
 * component with a newer version or a security advisory, those with an
 * advisory first, with the update Vespiary applies itself or the command to
 * run, then what could not be checked. With `security`, only the components
 * with an advisory.
 *
 * @param {{ node: any, reload: () => Promise<void>, where?: Markup, security?: boolean }}
 * props - The node row of GET /updates, a reload, where to read why a check
 * failed, and whether to list only security advisories
 * @returns {Markup} The notices and the table
 */
export const AvailableUpdates = ({ node, reload, where, security = false }) => {
  const items = securityFirst(
    security ? securityItems(node) : listedItems(node)
  );
  const nothing = items.length === 0 && (security || !hasSystemPackages(node));

  return html`<${PendingRequest} node=${node} reload=${reload} />
    <${LastResult} last=${node.report?.last ?? null} />
    ${items.length > 0 ? html`<${UpdatesTable} node=${node} items=${items} reload=${reload} />` : null}
    ${nothing ? html`<p>${security ? 'No known security advisories.' : upToDate(node)}</p>` : null}
    ${security ? null : html`<${SystemSection} node=${node} reload=${reload} />`}
    <${AdvisoryCheckFailed} error=${advisoryError(node)} />
    <${UncheckedLine} nodes=${[node]} where=${where} />`;
};

/**
 * The components of a node with an update, and what to do about each.
 *
 * @param {{ node: any, items: any[], reload: () => Promise<void> }} props
 * - The node row of GET /updates, its listed components, and a reload
 * @returns {Markup} The table
 */
const UpdatesTable = ({ node, items, reload }) =>
  html`<${DataTable}
    caption=${`Updates for ${node.name}`}
    class="table-wrap updates-table"
    columns=${['Component', 'Installed', 'Latest', 'How to update']}
  >
    ${items.map(
      item =>
        html`<${UpdateRow}
          key=${item.id}
          node=${node}
          item=${item}
          busy=${Boolean(node.request)}
          reload=${reload}
        />`
    )}
  <//>`;

/**
 * What a node with nothing listed is: up to date only when every component
 * could be checked.
 *
 * @param {any} node - The node row of GET /updates
 * @returns {string} The sentence
 */
const upToDate = node => {
  if (!node.report) {
    return 'Not checked yet.';
  }

  return uncheckedItems(node).length > 0
    ? 'Nothing to update.'
    : 'Everything is up to date.';
};

/**
 * Every component of a node with its installed and latest version, where
 * the latest came from and its status: the node's Info, where up-to-date
 * components are listed too.
 *
 * @param {{ node: any }} props - The node row of GET /updates
 * @returns {Markup} The table, or a note before the first check
 */
export const ComponentsTable = ({ node }) => {
  if (!node.report) {
    return html`<p class="muted small">Not checked yet.</p>`;
  }

  return html`<${DataTable}
    caption=${`Components of ${node.name}`}
    columns=${['Component', 'Installed', 'Latest', 'Source', 'Status']}
  >
    ${node.report.items.map(
      (/** @type {any} */ item) =>
        html`<${InfoRow} key=${item.id} item=${item} />`
    )}
  <//>`;
};

/**
 * One node on the Updates page: when it last checked, and what can be
 * updated there, or with `security` only its security advisories.
 *
 * @param {{ node: any, reload: () => Promise<void>, security?: boolean }}
 * props - The node row of GET /updates, a reload, and whether to list only
 * security advisories
 * @returns {Markup} The card
 */
export const NodeUpdatesCard = ({ node, reload, security = false }) => {
  /** Checks the node and reloads. */
  const check = async () => {
    await checkNode(node);
    await reload();
  };

  return html`<${Card}
    title=${`${node.name}${node.self ? ' (this node)' : ''}`}
    actions=${html`<${ActionButton} class="small" onClick=${check}
      ><${Icon} name="refresh" />Check now<//
    >`}
  >
    <div class="card-flow">
      <${CheckedLine} node=${node} />
      <${AvailableUpdates}
        node=${node}
        reload=${reload}
        security=${security}
        where=${html`See its Info on the
          <a href=${href('/nodes')}>Nodes</a> page for the reason`}
      />
    </div>
  <//>`;
};
