import { Time } from '../../components/ui/time.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @param {{note:string,at?:number}} [plan] - Server's decision for a parked job
 * @returns {Markup|null} Earliest retry or why none is scheduled */
export const retryPlan = plan =>
  plan
    ? html`<div class="retry-plan small muted">
        ${plan.note} ${plan.at && html`<${Time} exact at=${plan.at} />`}
      </div>`
    : null;
