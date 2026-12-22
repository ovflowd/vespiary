import { html } from '../../lib/html.mjs';
import { repairText } from '../../lib/merge-queue.mjs';

/** @param {any} repair - Stored repair evidence of a queue entry */
export function repairDetails(repair) {
  return html`<details>
    <summary>View repair · ${repair.stage}</summary>
    ${repair.attempts.map((/** @type {any} */ a) => html`<p>${a.target} · ${a.status} · ${a.tokens} tokens · ${a.duration} ms</p>`)}
    <pre>${repairText(repair.report)}</pre>
  </details>`;
}
