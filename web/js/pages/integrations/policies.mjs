import { useState } from 'preact/hooks';

import { SelectField } from '../../components/fields.mjs';
import { html } from '../../lib/html.mjs';
const choices = [
  { value: 'ask', label: 'Ask each time' },
  { value: 'once', label: 'Ask once per job' },
  { value: 'allow', label: 'Allow' },
  { value: 'deny', label: 'Deny' },
];
/** @param {{initial:any,apply:(input:any)=>void}} props - Reviewed declaration */
export const Policies = ({ initial, apply }) => {
  const [draft, set] = useState(initial.server);
  return html`<fieldset class="stack">
    <legend>Tool approval policies</legend>
    <${SelectField}
      label="Server default"
      value=${draft.policy ?? 'ask'}
      options=${choices}
      onChange=${(/** @type {string} */ policy) => set({ ...draft, policy })}
    />
    ${draft.tools.map(
      (/** @type {any} */ tool, /** @type {number} */ i) =>
        html`<${SelectField}
          label=${tool.name}
          value=${tool.policy ?? ''}
          options=${[{ value: '', label: 'Use server default' }, ...choices]}
          onChange=${(/** @type {string} */ policy) => {
            const next = structuredClone(draft);
            next.tools[i].policy = policy || undefined;
            set(next);
          }}
        />`
    )}
    <button onClick=${() => apply({ ...initial, server: draft })}>
      Save policies and request approval
    </button>
  </fieldset>`;
};
