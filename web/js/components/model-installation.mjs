import { bytes } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { nodeRequirements } from '../lib/marketplace.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';
import { Meter } from './ui/meter.mjs';

/** @import { ModelCardProps } from './model-catalogue.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * What to call each node: its name, with the id only where two share it.
 * @param {{node:{name:string,id:string}}[]} entries - Every node's report
 * @returns {(node:{name:string,id:string})=>string} A node's label
 */
export const nodeLabels = entries => {
  const shared = Map.groupBy(entries, ({ node }) => node.name);
  return ({ name, id }) =>
    (shared.get(name)?.length ?? 0) > 1 ? `${name} (${id})` : name;
};

/**
 * @param {{runtime:string,model:any,label:string,remove?: (runtime:string,model:any)=>Promise<void>}} props - Installed model and its removal action
 * @returns {Markup} Markup for the row, or no content when hidden.
 */
const InstalledCopy = ({ runtime, model, label, remove }) => html`
  <div class="row wrap model-installed-copy small">
    <span><code>${model.name}</code> ${model.detail}</span>
    <${Badge} tone="ok">${model.loaded ? 'In memory' : 'Installed'}<//>
    ${
      remove && runtime === 'ollama'
        ? html`<${ActionButton}
            class="small danger"
            label=${`Remove ${model.name} from ${label}`}
            onClick=${() => remove(runtime, model)}
            ><${Icon} name="trash" />Remove<//
          >`
        : null
    }
  </div>
`;

/**
 * @typedef {Pick<ModelCardProps,'remove'|'installOn'> & {primary:any}} InstallActions
 */

/**
 * @param {InstallActions & {entry:any,label:string}} props - Inventory and actions for one node
 * @returns {Markup} Markup for the tooltip, or no content when hidden.
 */
const InstallationRow = ({ entry, label, primary, installOn, remove }) => {
  const { node, error, pulls, runtimes } = entry;
  const copies = runtimes.flatMap((/** @type {any} */ runtime) =>
    runtime.models.map((/** @type {any} */ model) => ({
      runtime: runtime.runtime,
      model,
    }))
  );
  const pulling = pulls.some(
    (/** @type {any} */ pull) => pull.state === 'running'
  );

  let status = null;
  if (error) {
    status = html`<${Badge} tone="danger" detail=${error}>Unavailable<//>`;
  } else if (!copies.length) {
    status = pulling
      ? html`<${Badge} tone="info">Pulling<//>`
      : html`<${Badge}>Not installed<//>`;
  }

  return html`<li>
    <div class="row wrap model-installation-line">
      <${Tooltip} content=${node.id}>
        <strong tabindex="0">${label}</strong>
      <//>
      ${status}
      ${copies.map(
        (/** @type {any} */ copy) =>
          html`<${InstalledCopy}
            key=${`${copy.runtime}:${copy.model.name}`}
            ...${copy}
            label=${label}
            remove=${remove?.(entry)}
          />`
      )}
      ${
        !copies.length && !pulling && primary && installOn
          ? html`<${ActionButton}
              class="small"
              label=${`Install ${primary.id} on ${label}`}
              denied=${nodeRequirements(primary, entry).denied}
              onClick=${() => installOn(entry, primary)}
              >Install<//
            >`
          : null
      }
    </div>
    ${pulls.map((/** @type {any} */ pull) => html`<${PullProgress} pull=${pull} />`)}
  </li>`;
};

/**
 * @param {InstallActions & Pick<ModelCardProps,'inventory'>} props - Per-node status and actions
 * @returns {Markup} Installed variants and active pulls
 */
export const Installations = ({ inventory = [], ...actions }) => {
  const label = nodeLabels(inventory);
  return html`<section aria-labelledby="model-installation">
    <h3 id="model-installation">Installation</h3>
    <ul class="model-installations" role="list">
      ${inventory.map(
        entry =>
          html`<${InstallationRow}
            key=${entry.node.id}
            entry=${entry}
            label=${label(entry.node)}
            ...${actions}
          />`
      )}
    </ul>
  </section>`;
};

/**
 * A pull's progress: a bar while Ollama reports bytes, its status otherwise,
 * and why it failed.
 *
 * @param {{ pull: any }} props - The pull
 * @returns {Markup} The progress
 */
export const PullProgress = ({ pull }) => {
  if (pull.state === 'failed') {
    return html`<p class="small">
      <${Badge} tone="danger">Failed<//> <code>${pull.model}</code>:
      ${pull.error}
    </p>`;
  }

  if (pull.state === 'done') {
    return html`<p class="small">
      <${Badge} tone="ok" icon="check">Pulled<//> <code>${pull.model}</code>
    </p>`;
  }

  return html`<${Meter}
    label=${`Pulling ${pull.model}`}
    value=${pull.totalBytes ? pull.completedBytes : null}
    max=${pull.totalBytes || 100}
    detail=${pull.totalBytes ? `${bytes(pull.completedBytes)} of ${bytes(pull.totalBytes)}` : pull.status}
  />`;
};
