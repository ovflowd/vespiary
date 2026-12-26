import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { approvalPath } from '../../lib/approvals.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { targetName } from './target-name.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @type {Record<string, string>} */
const REQUEST_STATES = {
  approval: 'waiting for approval',
  queued: 'queued',
  draining: 'waiting for the node to drain',
  waiting: 'waiting for jobs to finish',
  running: 'installing',
};

/**
 * The pending update of a node, with a cancel button until it installs.
 * Another node's request is only marked when cancelled, and shows as
 * cancelling until that node lets go of it.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The notice, or nothing
 */
export const PendingRequest = ({ node, reload }) => {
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
    : `${targetName(node, request.target)} ${request.version}`;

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
