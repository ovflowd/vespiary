import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { mayEverywhere } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Send an immediate wake through the existing orchestrator controls.
 * @param {{ count?:number }} props - Requests still pending after a wake
 * @returns {Markup} Backlog warning
 */
export const RequestBacklog = ({ count = 0 }) =>
  count > 0 &&
  html`<${Notice} tone="warn">
    <div class="row between">
      <strong
        >${`Orchestrator is behind: ${count} ${count === 1 ? 'request' : 'requests'} waiting`}</strong
      >
      ${mayEverywhere('operate') && html`<${ActionButton} class="small" onClick=${nudge}>Nudge<//>`}
    </div>
  <//>`;

/** Wake the main orchestrator to check its queue. */
const nudge = async () => {
  await api.post('/orchestrator/nudge', {});
  toast('Nudged the orchestrator.', 'ok');
};
