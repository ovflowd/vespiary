import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** Owner-managed standing approvals for the next hour. */
export const Standing = () => {
  const grants = useResource(signal => api.get('/land-grants', { signal }), []);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const [project, select] = useState('');
  const [automatic, toggle] = useState(false);
  /** @param {string} id - Git project
   * @param {number} hours - Lifetime, zero to revoke
   */
  const change = async (id, hours) => {
    await api.post('/land-grants', { project: id, hours, automatic });
    grants.reload();
  };
  return html`<${Card} title="Standing Land approvals">
    <div class="stack">
      ${grants.data?.map(
        (/** @type {any} */ g) =>
          html`<div class="row">
            ${g.name} · ${g.actor} · until
            ${new Date(g.expiresAt).toLocaleString()}
            ${g.automatic ? ' · automatic' : ''}
            <${ActionButton} onClick=${() => change(g.id, 0)}>Revoke<//>
          </div>`
      )}
      <label
        >Git project<select
          value=${project}
          onChange=${(/** @type {any} */ e) => select(e.target.value)}
        >
          <option value="">Choose a project</option>
          ${projects.data?.projects.map((/** @type {any} */ p) => (p.sourceKind === 'git' ? html`<option value=${p.id}>${p.name}</option>` : null))}
        </select></label
      >
      <label
        ><input
          type="checkbox"
          checked=${automatic}
          onChange=${() => toggle(!automatic)}
        />
        Land approved work automatically</label
      >
      <${ActionButton} disabled=${!project} onClick=${() => change(project, 1)}
        >Grant Land approval for one hour<//
      >
    </div><//
  >`;
};
