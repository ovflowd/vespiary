import { html } from '../lib/html.mjs';
import { Badge } from './ui/badge.mjs';
import { StateBadge } from './ui/state-badge.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{waitingOn?: 'agent'|'human'|'none', status?: string, closeReason?: string|null, updatedAt: number, waitingForName?:string}} RequestStateData */

/** Show who can act next and when their wait began.
 * @param {{request:RequestStateData, forYou:boolean, compact?:boolean}} props - Request and viewer
 * @returns {Markup} Request status
 */
export const RequestState = ({ request, forYou, compact }) => {
  const { waitingOn, closeReason, status, updatedAt } = request;
  if (waitingOn === 'human' || waitingOn === 'agent') {
    const human = waitingOn === 'human';
    const person = forYou ? 'you' : (request.waitingForName ?? 'an owner');
    const assignee = human ? person : 'orchestrator';
    return html`<${Badge}
        icon=${human ? 'person' : 'robot'}
        tone=${human ? 'info' : 'neutral'}
      >
        Waiting for ${assignee}
      <//>
      ${!compact && html`<span class="muted small"> · Since <${Time} at=${updatedAt} /></span>`}`;
  }
  if (closeReason === 'auto') {
    return html`<${Badge} icon="robot" tone="ok">Answered by Vespiary<//>`;
  }
  if (
    closeReason === 'answered' ||
    (waitingOn === 'none' && status === 'open')
  ) {
    return html`<${Badge} tone="ok">Answered<//>`;
  }
  const finalStates = new Set(['obsolete', 'approved', 'denied', 'expired']);
  const state =
    closeReason && finalStates.has(closeReason) ? closeReason : status;
  return html`<${StateBadge} state=${state} />`;
};
