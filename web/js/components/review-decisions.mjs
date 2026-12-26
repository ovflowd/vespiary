import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { decideApproval } from './decide-approval.mjs';

/** @param {{approval:any,reload:()=>void}} props - Allowed owner decisions */
export function OwnerActions({ approval, reload }) {
  const choices = approval?.detail?.choices ?? [];
  /** @param {'approve'|'land'} decision - Owner choice */
  const decide = async decision => {
    const changed = await decideApproval(approval, decision);
    if (changed) {
      reload();
    }
  };
  return html` ${choices.includes('another') && html`<${ActionButton} class="small primary" opensDialog onClick=${() => decide('approve')}>Run another round<//>`}
  ${choices.includes('land') && html`<${ActionButton} class="small" opensDialog onClick=${() => decide('land')}>Accept findings<//>`}`;
}

/** @param {{id:string,reload:()=>void}} props - Last review of the accepted commit */
export function FreshReview({ id, reload }) {
  return html`<${ActionButton}
    class="small primary"
    onClick=${async () => {
      await api.post(`/jobs/${encodeURIComponent(id)}/run-again`, {});
      reload();
    }}
    >Request a fresh review<//
  >`;
}
