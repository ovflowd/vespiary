import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { providerChips, useNodes } from '../lib/provider-hosts.mjs';
import { AgentIcon } from './agent-label.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {ProviderTarget} from '../lib/provider-hosts.mjs' */

/**
 * @param {ProviderTarget & {inherit?:boolean,select:(id:string)=>void}} props - Active picker
 * @returns {Markup} Provider choices for this target
 */
export const ProviderChips = ({ inherit, select, ...target }) => {
  const { provider, role } = target;
  const nodes = useNodes(role !== 'orchestrator');
  const status = useResource(signal => api.get('/providers', { signal }), []);
  const pending = status.loading || (role !== 'orchestrator' && nodes === null);
  const options = providerChips(status.data, nodes, target);
  if (inherit) {
    options.unshift({ id: '', label: 'Swarm default' });
  }
  return html`<div class="model-providers" role="group" aria-label="Provider">
    ${options.map(
      ({ id, label, reason }) =>
        html`<${Tooltip} key=${id} content=${reason}>
          <button
            type="button"
            class="small"
            aria-pressed=${id === provider}
            aria-disabled=${Boolean(reason) || pending}
            onClick=${() => {
              if (!reason && !pending && id !== provider) {
                select(id);
              }
            }}
          >
            ${id ? html`<${AgentIcon} decorative agent=${{ provider: id }} />` : html`<${Icon} name="bolt" />`}
            ${label}
          </button>
        <//>`
    )}
  </div>`;
};
