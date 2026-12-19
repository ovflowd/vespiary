import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { TextField } from './fields.mjs';

/**
 * Project overrides and the saved repository's cleanup preview.
 * @param {{project:string,value:string,onInput:(value:string)=>void}} props - Project and draft
 * @returns {import('../types.d.ts').Markup} Policy controls
 */
export const GitPolicy = ({ project, value, onInput }) => {
  const [plan, setPlan] = useState(/** @type {any} */ (null));
  /** @param {string} [confirm] - Digest of the displayed preview */
  const scan = async confirm => {
    setPlan(null);
    const next = await api.post('/git/cleanup', { project, confirm });
    setPlan(next);
  };
  return html`<fieldset class="form">
    <legend>Git policy</legend>
    <p class="muted">
      Omitted fields inherit <a href="#/settings/gitPolicy">global defaults</a>.
      Queue delivery only raises an alert. Auto-merge, retention expiry and
      landing hooks are inactive.
    </p>
    <${TextField}
      label="Policy overrides (JSON)"
      multiline=${true}
      mono=${true}
      value=${value}
      onInput=${onInput}
    />
    <p class="muted">
      Preview merged job branches on GitHub using the saved project settings.
    </p>
    <${ActionButton} onClick=${() => scan()}>Clean up now<//>
    ${
      plan &&
      html`<p>
          ${plan.deleted ? 'Deleted' : 'Would delete'}
          ${(plan.deleted ?? plan.remove).length} branches
        </p>
        <ul>
          ${(plan.deleted ?? plan.remove).map((/** @type {any} */ b) => html`<li>${b.name} · ${b.commit.sha}${b.reason && ` · ${b.reason}`}</li>`)}
        </ul>
        <details>
          <summary>Kept (${plan.keep.length})</summary>
          <ul>
            ${plan.keep.map((/** @type {any} */ b) => html`<li>${b.name} · ${b.reason}</li>`)}
          </ul>
        </details>
        ${plan.remove?.length > 0 && html`<${ActionButton} class="danger" onClick=${() => scan(plan.confirm)}>Confirm deletion<//>`}`
    }
  </fieldset>`;
};
