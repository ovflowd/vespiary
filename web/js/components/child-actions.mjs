import { api } from '../lib/api.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { may, QUEUE_RUNNERS } from '../lib/rights.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { confirmAction } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { Toggletip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{rows:any[],projectId:string,reload:()=>void|Promise<void>}} props - All matching jobs across pages, and the project they share
 * @returns {Markup} Markup for “Sub-job actions”, or no content when hidden.
 */
export const ChildActions = ({ rows, projectId, reload }) => {
  if (!may(QUEUE_RUNNERS, { id: projectId })) {
    return null;
  }
  const children = rows.filter(r => r.type === 'parent');
  const queued = children.filter(r => r.state === 'queued');
  const failed = children.filter(r => r.state === 'failed');
  if (!queued.length && !failed.length) {
    return null;
  }
  return html` <${Toggletip}
    label="Sub-job actions"
    triggerClass="icon"
    icon=${html`<${Icon} name="more" />`}
    closeOnSelect
    alignEnd
  >
    ${failed.length > 0 && html`<${ActionButton} opensDialog onClick=${() => bulk('retry', failed, reload)}><${Icon} name="rerun" />Retry failed sub-jobs<//>`}
    ${queued.length > 0 && html`<${ActionButton} class="danger" opensDialog onClick=${() => bulk('cancel', queued, reload)}><${Icon} name="cancel" />Cancel queued sub-jobs<//>`}
  <//>`;
};

/** @param {string} action - Queue action
 * @param {any[]} selected - Eligible children
 * @param {()=>void|Promise<void>} reload - Refresh */
async function bulk(action, selected, reload) {
  const count = plural(selected.length, 'sub-job');
  const body = selected.map(r => r.title).join(', ');
  const yes = await confirmAction(
    action === 'cancel'
      ? {
          title: `Cancel ${count}?`,
          body,
          confirmLabel: 'Cancel jobs',
          dismissLabel: 'Keep jobs',
          danger: true,
        }
      : { title: `Retry ${count}?`, body, confirmLabel: 'Retry jobs' }
  );
  if (yes) {
    try {
      for (const r of selected) {
        const id = encodeURIComponent(r.id);
        if (action === 'cancel') {
          await api.post(`/jobs/${id}/cancel`, {});
        } else {
          await api.post(`/jobs/${id}/retry`, {});
        }
      }
    } finally {
      await reload();
    }
  }
}
