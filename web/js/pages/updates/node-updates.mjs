import { ActionButton, CopyButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Notice } from '../../components/notice.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  DataTable,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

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
  queued: 'queued',
  draining: 'waiting for the node to drain',
  waiting: 'waiting for jobs to finish',
  running: 'installing',
};

/**
 * Asks a node to update an agent CLI after the owner typed its id. The
 * dashboard always waits for jobs that use it (after-drain), so an update
 * never breaks a running job.
 *
 * @param {any} node - The node row
 * @param {any} item - The CLI
 * @returns {Promise<boolean>} False when the owner backed out
 */
const requestUpdate = async (node, item) => {
  const ok = await confirmAction({
    title: `Update ${item.label} on ${node.name}?`,
    body: `${node.name} stops taking new jobs, waits for jobs that use ${item.label} to finish, installs ${item.latest ?? 'the latest version'} and takes jobs again.`,
    confirmLabel: 'Update',
    danger: true,
    typed: item.id,
  });
  if (!ok) {
    return false;
  }

  await api.post('/updates/apply', {
    node: node.id,
    target: item.id,
    version: item.latest ?? undefined,
    mode: 'after-drain',
    confirm: item.id,
  });
  toast(`${item.label} will update on ${node.name}.`, 'ok');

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
  if (item.state === 'current' && !item.restartPending) {
    return null;
  }

  if (item.applicable && item.state === 'outdated') {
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
      >Update<//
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
 * One row of the components table.
 *
 * @param {{ node: any, item: any, busy: boolean, reload: () => Promise<void> }}
 * props - The node, the component, whether an update is pending, and a
 * reload
 * @returns {Markup} The row
 */
const ItemRow = ({ node, item, busy, reload }) =>
  html`<tr>
    <th scope="row">
      ${item.label}
      ${item.source ? html`<div class="muted small">${item.source}</div>` : null}
    </th>
    <td class="nowrap">${item.installed ?? DASH}</td>
    <td class="nowrap">${item.latest ?? DASH}</td>
    <td>
      <${Badge} tone=${STATE_TONES[item.state] ?? 'neutral'}
        >${STATE_LABELS[item.state] ?? item.state}<//
      >
      ${item.restartPending ? html` <${Badge} tone="info">restart pending<//>` : null}
      ${item.note ? html`<div class="muted small">${item.note}</div>` : null}
    </td>
    <td>
      <${ItemAction} node=${node} item=${item} busy=${busy} reload=${reload} />
    </td>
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
        ? `Asked ${node.name} to cancel; it stays drained until it confirms.`
        : `Update on ${node.name} cancelled.`,
      'ok'
    );
    await reload();
  };
  const state = request.cancelling
    ? 'cancelling, waiting for the node to confirm'
    : `${REQUEST_STATES[request.state] ?? request.state}${request.detail ? ` (${request.detail})` : ''}`;
  const cancellable = request.state !== 'running' && !request.cancelling;

  // Not a live region: the detail changes while it waits and the page
  // reloads every few seconds, so screen readers would repeat it; the toasts
  // announce what the owner did.
  return html`<${Notice} tone="warn" class="row between">
    <span>
      <strong>${request.target} ${request.version}</strong>: ${state}
    </span>
    ${cancellable ? html`<${ActionButton} class="small" onClick=${cancel}>Cancel<//>` : null}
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

  const text = `${last.target}: ${last.from ?? '?'} → ${last.to ?? '?'}`;

  // Not a live region: its relative time changes on every reload, and screen
  // readers would read it out again each time.
  return html`<${Notice}
    tone=${last.ok ? 'ok' : 'danger'}
    title=${`Last update ${last.ok ? 'done' : 'failed'}`}
  >
    (<${Time} at=${last.at} />):
    ${text}${last.error ? html`<p class="small">${last.error}</p>` : null}${last.note ? html`<p class="small">${last.note}</p>` : null}
  <//>`;
};

/**
 * One node: when it last checked, its pending and last update, and every
 * component with its installed and latest version.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node row of
 * GET /updates, and a reload
 * @returns {Markup} The card
 */
export const NodeUpdates = ({ node, reload }) => {
  const report = node.report;
  /** Checks the node (this one now, another on its next round). */
  const check = async () => {
    const result = await api.post('/updates/check', { node: node.id });
    toast(
      result.queued
        ? `${node.name} checks on its next round.`
        : 'Checked for updates.',
      'ok'
    );
    await reload();
  };
  const title = `${node.name}${node.self ? ' (this node)' : ''}`;

  return html`<${Card}
    title=${title}
    actions=${html`<${ActionButton} class="small" onClick=${check}>Check now<//>`}
  >
    <p class="muted small">
      ${report ? html`Checked <${Time} at=${report.checkedAt} />` : 'Not checked yet.'}
      ${node.role === 'satellite' ? ' Satellites report every 30 seconds.' : ''}
    </p>
    <${PendingRequest} node=${node} reload=${reload} />
    <${LastResult} last=${report?.last ?? null} />
    ${
      report
        ? html`<${DataTable}
            caption=${`Components of ${node.name}`}
            columns=${[
              { label: 'Component' },
              { label: 'Installed' },
              { label: 'Latest' },
              { label: 'Status' },
              ACTIONS_COLUMN,
            ]}
          >
            ${report.items.map(
              (/** @type {any} */ item) =>
                html`<${ItemRow}
                  key=${item.id}
                  node=${node}
                  item=${item}
                  busy=${Boolean(node.request)}
                  reload=${reload}
                />`
            )}
          <//>`
        : null
    }
  <//>`;
};
