import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CardAction, CardActions } from '../../components/card-actions.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { NodeModels } from '../../components/model-picker.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayEverywhere } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { blockedActions } from './reach.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The dialogs a node card opens.
 *
 * @typedef {'limits' | 'housekeeping' | 'update' | 'files' | 'tunnel' | 'info'} NodeDialogKind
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
    body: 'It finishes the jobs it is running and takes no new ones until you choose Resume.',
    confirmLabel: 'Drain',
  });
  if (ok) {
    await api.post(`/nodes/${id}/drain`, {});
    const state = node.jobs?.length ? 'draining' : 'drained';
    toast(`${node.name} is ${state}.`, 'ok');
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
    body:
      node.role === 'satellite'
        ? 'Only for nodes that are gone for good. Its token stops working, so it needs a new one from Add node to come back. Provider sign-ins on that machine stay there.'
        : 'Only for nodes that are gone for good. This one registers itself again the next time it starts.',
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
 * The gear of a node. A satellite's own dashboard cannot set it: the primary's
 * values would replace whatever it saved.
 *
 * @param {{ node: any, selfId: string | undefined, onClick: () => void }}
 * props - The node, the node serving the dashboard and what opens its settings
 * @returns {Markup} Settings
 */
const SettingsButton = ({ node, selfId, onClick }) =>
  html`<${CardAction}
    label=${`Settings of ${node.name}`}
    text="Settings"
    icon="settings"
    denied=${node.role === 'satellite' && node.id === selfId ? "Set these in the primary's dashboard" : null}
    onClick=${onClick}
  />`;

/**
 * @param {{ node: any, updates: number, onClick: () => void }} props - The
 * node, how many updates it has and what opens them
 * @returns {Markup} Update
 */
const UpdateButton = ({ node, updates, onClick }) =>
  html`<${CardAction}
    label=${`Update ${node.name}`}
    text="Update"
    icon="updates"
    count=${updates}
    onClick=${onClick}
  />`;

/**
 * @param {{ node: any, onClick: () => Promise<void> }} props - The node and
 * what toggles it
 * @returns {Markup} Drain, or Resume of a drained node
 */
const DrainButton = ({ node, onClick }) =>
  html`<${CardAction}
    label=${node.draining ? `Resume ${node.name}` : `Drain ${node.name}`}
    text=${node.draining ? 'Resume' : 'Drain'}
    icon=${node.draining ? 'play' : 'pause'}
    opensDialog=${!node.draining}
    onClick=${onClick}
  />`;

/**
 * The actions of one node as icon buttons: its dialogs (info, updates,
 * housekeeping, shared files, a satellite's tunnel), draining and resuming,
 * and removal. The node serving the dashboard cannot be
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

  const info = html`<${CardAction}
    label=${`Info on ${node.name}`}
    text="Info"
    icon="info"
    onClick=${() => open('info')}
  />`;
  const operates = mayEverywhere('operate');
  if (!operates) {
    return html`<${CardActions}>${info}<//>`;
  }
  const admin = isAdmin();
  const removable = admin && node.id !== selfId;

  return html`<${CardActions}
    remove=${removable ? html`<${ActionButton} class="small icon danger" label=${`Remove ${node.name}`} opensDialog onClick=${() => run(removeNode)}><${Icon} name="trash" /><//>` : null}
  >
    ${info}
    ${admin && html`<${SettingsButton} node=${node} selfId=${selfId} onClick=${() => open('limits')} />`}
    ${mayEverywhere('manage') && html`<${NodeModels} node=${node} initial=${models} />`}
    ${admin && html`<${UpdateButton} node=${node} updates=${updates} onClick=${() => open('update')} />`}
    <${DrainButton} node=${node} onClick=${() => run(toggleDrain)} />
    <${CardAction}
      label=${`Housekeeping on ${node.name}`}
      text="Housekeeping"
      icon="wrench"
      denied=${blocked.housekeeping}
      onClick=${() => open('housekeeping')}
    />
    ${
      admin &&
      html`<${CardAction}
        label=${`Files on ${node.name}`}
        text="Files"
        icon="download"
        denied=${blocked.files}
        onClick=${() => open('files')}
      />`
    }
    ${admin && node.tunnel ? html`<${CardAction} label=${`Tunnel of ${node.name}`} text="Tunnel" icon="network" onClick=${() => open('tunnel')} />` : null}
  <//>`;
};

/** @import {Command} from '../../lib/list-actions.mjs' */
/** @param {boolean} drain - Whether to stop assigning jobs
 * @returns {Command} Node state change */
export function drainAction(drain) {
  return {
    label: drain ? 'Drain' : 'Resume',
    icon: drain ? 'pause' : 'play',
    noun: 'node',
    confirm: drain
      ? 'Selected nodes finish running jobs and take no new ones until you choose Resume.'
      : undefined,
    /** @param {any} node - Cluster member
     * @returns {boolean} Whether the command matches the row */
    eligible: node => Boolean(node.draining) !== drain,
    /** @param {any} node - Cluster member
     * @returns {Promise<unknown>} Update the node */
    apply: node =>
      drain
        ? api.post(`/nodes/${encodeURIComponent(node.id)}/drain`, {})
        : api.post(`/nodes/${encodeURIComponent(node.id)}/undrain`, {}),
  };
}
