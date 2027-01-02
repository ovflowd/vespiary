import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { decideApproval } from './decide-approval.mjs';
import { Icon } from './icons.mjs';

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
  return html` ${choices.includes('another') && html`<${ActionButton} class="small primary" opensDialog onClick=${() => decide('approve')}>Run another round<//>`}
  ${choices.includes('land') && html`<${ActionButton} class="small" opensDialog onClick=${() => decide('land')}><${Icon} name="git-merge" />Accept findings<//>`}
  ${approval && dismiss && html`<${ActionButton} class="small ghost" opensDialog title="Close it without answering. Nothing is approved" onClick=${() => decide('dismiss')}>Dismiss<//>`}`;
}

/**
 * @param {{id:string,reload:()=>void}} props - Last review of the commit
 * @returns {Markup} The action button, or nothing once that review is deleted.
 */
export function FreshReview({ id, reload }) {
  const source = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['job.updated'] }
  );
  if (!source.data) {
    return null;
  }
  return html`<${ActionButton}
    class="small primary"
    onClick=${async () => {
      await api.post(`/jobs/${encodeURIComponent(id)}/run-again`, {});
      reload();
    }}
    >Request a fresh review<//
  >`;
}
