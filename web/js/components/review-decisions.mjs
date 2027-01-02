import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { decideApproval } from './decide-approval.mjs';
import { Icon } from './icons.mjs';
import { RowAction } from './row-actions.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{approval:any,reload:()=>void}} props - Allowed owner decisions
 * @returns {Markup} Markup for the action button.
 */
export function OwnerActions({ approval, reload }) {
  // The server says who may decide and who may only close it.
  const { approve, dismiss } = approval?.may ?? {
    approve: isAdmin(),
    dismiss: isAdmin(),
  };
  const choices = approve ? (approval?.detail?.choices ?? []) : [];
  /** @param {'approve'|'land'|'dismiss'} decision - Owner choice */
  const decide = async decision => {
    const changed = await decideApproval(approval, decision);
    if (changed) {
      reload();
    }
  };
  return html` ${choices.includes('another') && html`<${ActionButton} class="small icon primary" label="Run another round" opensDialog onClick=${() => decide('approve')}><${Icon} name="rerun" /><//>`}
  ${choices.includes('land') && html`<${ActionButton} class="small icon ghost" label="Accept findings" opensDialog onClick=${() => decide('land')}><${Icon} name="git-merge" /><//>`}
  ${approval && dismiss && html`<${ActionButton} class="small icon ghost" label="Dismiss" opensDialog title="Close it without answering. Nothing is approved" onClick=${() => decide('dismiss')}><${Icon} name="close" /><//>`}`;
}

/**
 * @param {{id:string,reload:()=>void,iconOnly?:boolean}} props - Last review and display mode
 * @returns {Markup} The action button, or nothing once that review is deleted.
 */
export function FreshReview({ id, reload, iconOnly }) {
  const source = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['job.updated'] }
  );
  if (!source.data) {
    return null;
  }
  /** @returns {Promise<void>} Once a fresh review is queued. */
  const run = async () => {
    await api.post(`/jobs/${encodeURIComponent(id)}/run-again`, {});
    reload();
  };
  const label = 'Request a fresh review';
  return iconOnly
    ? html`<${RowAction}
        primary
        icon="rerun"
        label=${label}
        title=${label}
        onClick=${run}
      />`
    : html`<${ActionButton} class="small primary" onClick=${run}>${label}<//>`;
}
