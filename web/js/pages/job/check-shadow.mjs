import { Card } from '../../components/ui/card.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @param {{shadow:any}} props - Shadow results
 * @returns {Markup} What a proposed rule would have missed */
export function CheckShadow({ shadow }) {
  if (!shadow) {
    return null;
  }
  const proposal = shadow.proposal;
  return html`<${Card} title="Check rules">
    <div class="stack break-anywhere">
      <div>
        Rules skipped no
        checks.${shadow.reason && ` Full list (${shadow.reason}).`}
      </div>
      ${proposal?.mode === 'selected' ? html`<div>Would run ${proposal.selected.map((/** @type {any} */ c) => c.name + (c.files ? ` (${plural(c.files.length, 'file')})` : '')).join(', ')}. Estimated saving from omitted checks · ${(shadow.savedMs / 1000).toFixed(1)} s.</div>` : null}
      ${proposal?.leftOut?.map((/** @type {any} */ c) => html`<div>Would omit ${c.name} under ${c.rules.join(', ')}</div>`)}
      ${shadow.inputs?.guards?.map((/** @type {string} */ g) => html`<div>Guard failed · ${g}</div>`)}
      ${shadow.misses?.map((/** @type {any} */ miss) => html`<strong>${miss.rule} missed ${miss.check}</strong>`)}
    </div><//
  >`;
}
