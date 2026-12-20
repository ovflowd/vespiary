import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { NodeModels } from '../../components/model-picker.mjs';
import { RowActions } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { blockedActions } from './reach.mjs';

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
 * A node action as an icon button, named and with its name as a tooltip. One
 * that cannot run from here stays in the tab order, so its tooltip, which
 * says why, is reachable, and does nothing.
 *
 * @param
 * {{ label: string, icon: string, blocked?: string | null, count?: number, onClick: () => void }}
 * props - The name, the icon, why it cannot run, a count to show on it, and
 * the click handler
 * @returns {Markup} The button and its tooltip
 */
const IconAction = ({ label, icon, blocked, count, onClick }) => {
  const name = count ? `${label} (${count} available)` : label;

  return html`<${Tooltip} content=${blocked ?? name}>
    <button
      type="button"
      class="small icon"
      aria-disabled=${blocked ? 'true' : undefined}
      onClick=${blocked ? undefined : onClick}
    >
      <${Icon} name=${icon} /><span class="sr-only">${name}</span
      >${count ? html`<span class="count" aria-hidden="true">${count}</span>` : null}
    </button>
  <//>`;
};

/**
 * The actions of one node as icon buttons: its dialogs (info, updates,
 * housekeeping, shared files, a satellite's tunnel), draining and resuming,
 * and removal, a text button; the node serving the dashboard cannot be
 * removed. A dialog that cannot open from here says why in its tooltip.
 * Anyone but an owner gets the info only.
 *
 * @param
 * {{ node: any, selfId: string | undefined, updates: number, models?: any, open: (kind: NodeDialogKind) => void, reload: () => Promise<void> }}
 * props - The node, the node serving the dashboard, how many updates it has,
 * how to open one of its dialogs, and a reload
 * @returns {Markup} The button row and, for owners, model settings
 */
export const NodeActions = ({
  node,
  selfId,
  updates,
  models,
  open,
  reload,
}) => {
  const blocked = blockedActions(node, selfId);

  /** @param {(node: any) => Promise<boolean>} action - What to do with the node */
  const run = async action => {
    const done = await action(node);
    if (done) {
      await reload();
    }
  };

  const info = html`<${IconAction}
    label=${`Info on ${node.name}`}
    icon="info"
    onClick=${() => open('info')}
  />`;
  if (!isAdmin()) {
    return html`<${RowActions}>${info}<//>`;
  }

  return html`<div class="stack node-actions">
    <${RowActions}>
      ${info}
      <${IconAction}
        label=${`Update ${node.name}`}
        icon="updates"
        count=${updates}
        onClick=${() => open('update')}
      />
      <${IconAction}
        label=${`Housekeeping on ${node.name}`}
        icon="wrench"
        blocked=${blocked.housekeeping}
        onClick=${() => open('housekeeping')}
      />
      <${IconAction}
        label=${`Files on ${node.name}`}
        icon="download"
        blocked=${blocked.files}
        onClick=${() => open('files')}
      />
      ${node.tunnel ? html`<${IconAction} label=${`Tunnel of ${node.name}`} icon="network" onClick=${() => open('tunnel')} />` : null}
      <${IconAction}
        label=${node.draining ? `Resume ${node.name}` : `Drain ${node.name}`}
        icon=${node.draining ? 'play' : 'pause'}
        onClick=${() => void run(toggleDrain)}
      />
      ${node.id === selfId ? null : html`<${ActionButton} class="small danger" onClick=${() => run(removeNode)}><${Icon} name="trash" />Remove<//>`}
    <//>
    <${NodeModels} node=${node} initial=${models} />
  </div>`;
};
