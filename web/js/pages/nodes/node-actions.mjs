import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { unreachable } from './reach.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The dialogs a node card opens.
 *
 * @typedef {'housekeeping' | 'update' | 'files' | 'tunnel' | 'info'} NodeDialogKind
 */

/**
 * Drains a node (after a confirmation) or takes it back into service.
 *
 * @param {any} node - The node
 * @returns {Promise<boolean>} False when the user backed out
 */
const toggleDrain = async node => {
  const id = encodeURIComponent(node.id);
  if (node.draining) {
    await api.post(`/nodes/${id}/undrain`, {});
    toast(`${node.name} takes jobs again.`, 'ok');

    return true;
  }

  const ok = await confirmAction({
    title: `Drain ${node.name}?`,
    body: 'It finishes the jobs it is running and takes no new ones until you undrain it.',
    confirmLabel: 'Drain',
  });
  if (ok) {
    await api.post(`/nodes/${id}/drain`, {});
    toast(`${node.name} is draining.`, 'ok');
  }

  return ok;
};

/**
 * Removes a node after a typed confirmation.
 *
 * @param {any} node - The node
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeNode = async node => {
  const ok = await confirmAction({
    title: `Remove ${node.name}?`,
    body: 'Only for nodes that are gone for good. A node that is still running registers itself again.',
    confirmLabel: 'Remove node',
    danger: true,
    typed: node.name,
  });
  if (ok) {
    await api.del(`/nodes/${encodeURIComponent(node.id)}`);
    toast(`${node.name} removed.`, 'ok');
  }

  return ok;
};

/**
 * The Update button, with how many components can be updated.
 *
 * @param {{ count: number, onClick: () => void }} props - The number of
 * updates and the click handler
 * @returns {Markup} The button
 */
const UpdateButton = ({ count, onClick }) =>
  html`<button
    type="button"
    class="small"
    aria-label=${count ? `Update (${count} available)` : undefined}
    onClick=${onClick}
  >
    <${Icon}
      name="updates"
    />Update${count ? html` <span class="count" aria-hidden="true">${count}</span>` : null}
  </button>`;

/**
 * Why a node's Housekeeping and Files cannot open from this dashboard right
 * now: a satellite that is offline or too old for its janitor, or a member's
 * files, which only its own dashboard reaches. A node without `files` still
 * opens Files, to show how to turn sharing on, and a member's last janitor
 * pass is in the store the members share.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string | undefined} selfId - The node serving the dashboard
 * @returns {{ housekeeping: string | null, files: string | null }} The
 * reasons, null where it opens
 */
export const blockedActions = (node, selfId) => ({
  housekeeping:
    node.role === 'satellite'
      ? unreachable(node, selfId, 'janitor.report', 'Housekeeping')
      : null,
  files: (node.capabilities ?? []).includes('files')
    ? unreachable(node, selfId)
    : null,
});

/**
 * A dialog's button, or the same button disabled with why it cannot open.
 *
 * @param {{ label: string, blocked: string | null, onClick: () => void }}
 * props - The label, why it cannot open, and the click handler
 * @returns {Markup} The button
 */
const DialogButton = ({ label, blocked, onClick }) =>
  html`<button
    type="button"
    class="small"
    disabled=${Boolean(blocked)}
    title=${blocked ?? undefined}
    onClick=${onClick}
  >
    ${label}
  </button>`;

/**
 * The actions of one node: its dialogs (housekeeping, updates, shared files,
 * a satellite's tunnel and info), draining, and removal; the node serving
 * the dashboard cannot be removed. A dialog that cannot open from here is
 * disabled, and the line under the buttons says why. Anyone but an owner
 * gets the info only.
 *
 * @param
 * {{ node: any, selfId: string | undefined, updates: number, open: (kind: NodeDialogKind) => void, reload: () => Promise<void> }}
 * props - The node, the node serving the dashboard, how many updates it has,
 * how to open one of its dialogs, and a reload
 * @returns {Markup} The button row
 */
export const NodeActions = ({ node, selfId, updates, open, reload }) => {
  const blocked = blockedActions(node, selfId);
  const reasons = [...new Set([blocked.housekeeping, blocked.files])].filter(
    Boolean
  );

  /** @param {(node: any) => Promise<boolean>} action - What to do with the node */
  const run = async action => {
    const done = await action(node);
    if (done) {
      await reload();
    }
  };

  const info = html`<button
    type="button"
    class="small"
    onClick=${() => open('info')}
  >
    <${Icon} name="info" />Info
  </button>`;
  if (!isAdmin()) {
    return html`<${RowActions}>${info}<//>`;
  }

  return html`<${RowActions}>
      ${info}
      <${UpdateButton} count=${updates} onClick=${() => open('update')} />
      <${DialogButton}
        label="Housekeeping"
        blocked=${blocked.housekeeping}
        onClick=${() => open('housekeeping')}
      />
      <${DialogButton}
        label="Files"
        blocked=${blocked.files}
        onClick=${() => open('files')}
      />
      ${
        node.tunnel
          ? html`<${DialogButton}
              label="Tunnel"
              blocked=${null}
              onClick=${() => open('tunnel')}
            />`
          : null
      }
      <${ActionButton} class="small" onClick=${() => run(toggleDrain)}
        ><${Icon}
          name=${node.draining ? 'play' : 'pause'}
        />${node.draining ? 'Undrain' : 'Drain'}<//
      >
      ${node.id === selfId ? null : html`<${ActionButton} class="small danger" onClick=${() => run(removeNode)}><${Icon} name="trash" />Remove<//>`}
    <//>
    ${reasons.map(reason => html`<p class="muted small">${reason}</p>`)}`;
};
