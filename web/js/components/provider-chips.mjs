import { ACCOUNT_PROVIDERS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import {
  providerChips,
  providerQuery,
  useProviderStatus,
  useNodes,
} from '../lib/provider-hosts.mjs';
import { AgentIcon } from './agent-label.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {ProviderTarget} from '../lib/provider-hosts.mjs' */

/**
 * @param {ProviderTarget & {account?:boolean,inherit?:boolean,status?:ReturnType<typeof useProviderStatus>,select:(id:string,needsModel?:boolean)=>void}} props - Active picker
 * @returns {Markup} Provider choices for this target
 */
export const ProviderChips = ({
  account,
  inherit,
  select,
  status: supplied,
  ...target
}) => {
  const { provider, role } = target;
  const nodes = useNodes(!account && role !== 'orchestrator');
  const fetched = useProviderStatus(
    account || supplied ? null : providerQuery(target.project, target.node)
  );
  const status = supplied ?? fetched;
  const pending =
    !account && (status.loading || (role !== 'orchestrator' && nodes === null));
  const options = providerChips(
    account ? { providers: ACCOUNT_PROVIDERS } : status.data,
    nodes,
    target
  );
  if (inherit) {
    options.unshift({ id: '', label: 'Swarm default' });
  }
  const available = options.filter(item => !item.reason);
  const unavailable = options.filter(item => item.reason);
  /**
   * @param {typeof options} items - Providers with the same availability
   * @returns {Markup} Markup for the tooltip.
   */
  const grid = items =>
    html`<div class="model-provider-grid" onKeyDown=${navigate}>
      ${items.map(
        ({ id, label, reason, needsModel }) =>
          html`<${Tooltip} key=${id} content=${reason}>
            <button
              type="button"
              class="small"
              aria-label=${label}
              aria-pressed=${id === provider}
              aria-disabled=${Boolean(reason) || pending}
              onClick=${() => {
                if (!reason && !pending && id !== provider) {
                  select(id, needsModel);
                }
              }}
            >
              ${id ? html`<${AgentIcon} decorative agent=${{ provider: id }} />` : html`<${Icon} name="nodes" />`}
              ${label.replaceAll(/^(OpenAI |GitHub )| Code$| \(.*\)$/g, '')}
              ${id === provider && html`<${Icon} name="check" />`}
            </button>
          <//>`
      )}
    </div>`;
  return html`<div class="model-providers" role="group" aria-label="Provider">
    ${available.length > 0 && grid(available)}
    ${unavailable.length > 0 && html`<small>Unavailable</small>${grid(unavailable)}`}
  </div>`;
};

/** @param {KeyboardEvent} event - Move within the two-column provider group. */
const navigate = event => {
  const offset = new Map([
    ['ArrowLeft', -1],
    ['ArrowRight', 1],
    ['ArrowUp', -2],
    ['ArrowDown', 2],
  ]).get(event.key);
  if (!offset) {
    return;
  }
  event.preventDefault();
  const grid = /** @type {HTMLElement} */ (event.currentTarget);
  const buttons = [...grid.querySelectorAll('button')];
  const index = buttons.indexOf(
    /** @type {HTMLButtonElement} */ (event.target)
  );
  buttons[index + offset]?.focus();
};
