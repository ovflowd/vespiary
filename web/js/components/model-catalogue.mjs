import { bytes, DASH, plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import {
  variantTags,
  nodeRequirements,
  summarizeFits,
} from '../lib/marketplace.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { FieldRow } from './field-row.mjs';
import { Icon } from './icons.mjs';
import { MarketplaceDetail } from './marketplace.mjs';
import { Installations, nodeLabels } from './model-installation.mjs';
import { Notice } from './notice.mjs';
import { ActionsCell } from './row-actions.mjs';
import { Toggletip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';
import { ACTIONS_COLUMN, DataTable } from './ui/data-table.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

export { nodeLabels, PullProgress } from './model-installation.mjs';

/** How each fit reads on its badge, and its tone. */
export const FITS =
  /** @type {Record<string, { text: string, tone: Tone }>} */ ({
    gpu: { text: 'GPU', tone: 'ok' },
    partial: { text: 'GPU + CPU', tone: 'warn' },
    cpu: { text: 'CPU only', tone: 'warn' },
    none: { text: 'too big', tone: 'danger' },
    unsupported: { text: 'unsupported', tone: 'danger' },
    unavailable: { text: 'unavailable', tone: 'danger' },
    unknown: { text: 'unknown', tone: 'neutral' },
  });

/** The runtimes' names. */
export const RUNTIME_LABELS = /** @type {Record<string, string>} */ ({
  ollama: 'Ollama',
  mlx: 'MLX',
});

/**
 * Whether a model size fits one node, as a badge whose tooltip says why.
 *
 * @param {{ fit: { node: string, level: string, text: string } }} props - The
 * fit
 * @returns {Markup} The badge
 */
export const FitBadge = ({ fit }) => {
  const look = FITS[fit.level] ?? FITS.unknown;

  return html`<${Badge} tone=${look.tone} detail=${fit.text}
    >${fit.node}: ${look.text}<//
  >`;
};

/**
 * One size of a catalogue model: its download, the memory it needs, where it
 * fits, and Install, or Installed where the target node has it. Install says
 * why it is off on a node that cannot run the runtime.
 *
 * @param
 * {{ variant: any, inventory:any[], input:string, date?:string, installed: boolean, onInstall?: () => Promise<unknown>, pulling?: boolean, denied?: string | null }}
 * props - The size, whether the target node has it, what Install does (none
 * for someone who may not), whether it is being pulled and why it cannot be
 * @returns {Markup} The row
 */
const VariantRow = ({
  variant,
  inventory,
  input,
  date,
  installed,
  onInstall,
  pulling,
  denied,
}) => {
  let action = null;

  if (installed) {
    action = html`<${Badge} tone="ok" icon="check">Installed<//>`;
  } else if (pulling) {
    action = html`<${Badge} tone="info">Pulling<//>`;
  } else if (onInstall) {
    action = html`<${ActionButton}
      class="small"
      label=${`Install ${variant.id}`}
      onClick=${onInstall}
      denied=${denied}
      ><${Icon} name="download" />Install<//
    >`;
  }

  return html`<tr>
    <th scope="row">
      <code class="break-anywhere">${variant.id}</code>
      ${variant.default ? html` <span class="muted small">default</span>` : null}
    </th>
    <td data-label="Model details">
      <div>
        ${variant.parameters ?? variant.label.match(/[0-9.]+[bm]/i)?.[0] ?? DASH}
        ·
        ${variant.quantization ?? variant.id.match(/\b(?:[0-9]+-?bit|i?q[0-9][a-z0-9_]*|(?:mx|b)?fp[0-9]+)\b/i)?.[0] ?? DASH}
      </div>
      <div class="muted small">${variant.updatedAt ?? date ?? DASH}</div>
    </td>
    <td data-label="Disk / memory">
      <div>${bytes(variant.sizeBytes)} disk</div>
      <div>${bytes(variant.requiredBytes)} memory</div>
    </td>
    <td data-label="Context / input">
      <div>${variant.context ?? DASH}</div>
      <div>${input}</div>
    </td>
    <td>
      <${FitSummary} variant=${variant} inventory=${inventory} />
    </td>
    <${ActionsCell}>${action}<//>
  </tr>`;
};

const VARIANT_COLUMNS = [
  'Tag',
  'Model details',
  'Disk / memory',
  'Context / input',
  'Fits',
  ACTIONS_COLUMN,
];

/**
 * @typedef {object} ModelCardProps
 * @property {string[]} [eligible] - Downloads matching the browse filters
 * @property {Markup} [history] - Audit events
 * @property {(variant:any)=>Markup} [selector] - Node selector
 * @property {string} [updated] - Catalogue date
 * @property {any[]} [inventory] - This family's installations
 * @property {(entry:any)=>(runtime:string,model:any)=>Promise<void>} [remove] - Confirm removal
 * @property {(entry:any,variant:any)=>Promise<unknown>} [installOn] - Pulls a size onto an inventory node
 * @property {any} model - The catalogue entry
 * @property {Set<string>} [installed] - Models the target node has, by
 * `<runtime>:<name>`
 * @property {Set<string>} [pulling] - Models being pulled there, the same way
 * @property {(variant: any) => Promise<unknown>} [onInstall] - Pulls a size
 * onto the target node; none for someone who may not
 * @property {{ id: string, name: string }} [target] - The node Install puts
 * the model on
 */

/**
 * @param {ModelCardProps & {denial:(variant:any)=>string|null}} props - All tags for this runtime
 * @returns {Markup} Markup for the data table.
 */
function Variants({
  model,
  inventory = [],
  installed,
  pulling,
  onInstall,
  updated,
  denial,
}) {
  return html`
    <h3>Versions and sizes</h3>
    <${DataTable}
      class="model-variants stacked-table"
      caption=${`${model.family} sizes`}
      columns=${VARIANT_COLUMNS}
    >
      ${model.variants.map(
        (/** @type {any} */ variant) =>
          html`<${VariantRow}
            inventory=${inventory}
            date=${updated}
            input=${variantTags(model.tags, variant).includes('vision') ? 'Text, image' : 'Text'}
            variant=${variant}
            installed=${installed?.has(`${model.runtime}:${variant.id}`) ?? false}
            pulling=${pulling?.has(`${model.runtime}:${variant.id}`) ?? false}
            onInstall=${onInstall ? () => onInstall(variant) : undefined}
            denied=${denial(variant)}
          />`
      )}
    <//>
  `;
}

/**
 * @param {{unavailable:string|null,message?:string}} props - Why the target cannot install, or how the model fits it
 * @returns {Markup} Markup for “Not available on this node”, or no content when hidden.
 */
function InstallNote({ unavailable, message }) {
  if (unavailable) {
    return html`<${Notice} tone="warn" title="Not available on this node"
      >${unavailable}<//
    >`;
  }
  return message ? html`<small class="muted">${message}</small>` : null;
}

/**
 * @param {ModelCardProps & {primary:any,unavailable:string|null,message?:string}} props - Selected tag and target
 * @returns {Markup} Markup for the model install, or no content when hidden.
 */
function ModelAction({
  model,
  primary,
  installed,
  pulling,
  inventory = [],
  onInstall,
  selector,
  unavailable,
  message,
}) {
  const key = `${model.runtime}:${primary?.id}`;
  const count = inventory.filter(row =>
    row.runtimes.some((/** @type {any} */ runtime) => runtime.models.length)
  ).length;
  return html`<div class="model-install stack">
    ${count ? html`<${Badge} tone="ok">Installed on ${plural(count, 'node')}<//>` : null}
    <${FieldRow}>
      ${selector?.(primary)}
      ${primary && onInstall && !installed?.has(key) && !pulling?.has(key) ? html`<${ActionButton} class="primary" denied=${unavailable} onClick=${() => onInstall(primary)}>Install ${primary.label}<//>` : null}
    <//>
    <${InstallNote} unavailable=${unavailable} message=${message} />
  </div>`;
}

/**
 * Why the chosen node cannot install the tag, or how the model fits it.
 *
 * @param {any} primary - Tag the card offers
 * @param {boolean|undefined} installed - The node already has it
 * @param {boolean} chooses - The card shows a node selector
 * @param {{denial:(variant:any)=>string|null|undefined,entry:any}} node - The
 * node's report and why it refuses a tag
 * @returns {{ unavailable: string | null; message: string | undefined }} The unavailable reason and optional model status message.
 */
const targetState = (primary, installed, chooses, { denial, entry }) => {
  const unavailable = primary && !installed ? denial(primary) : null;
  const message =
    chooses && !unavailable && primary
      ? nodeRequirements(primary, entry).message
      : undefined;
  return { unavailable: unavailable ?? null, message };
};

/**
 * Builds the marketplace listing from a model and its current leading variant.
 * @param {any} model - Catalogue family
 * @param {any} primary - First eligible variant, when one exists
 * @returns {object} The listing displayed by MarketplaceDetail
 */
export const modelListing = (model, primary) => {
  const runtime = RUNTIME_LABELS[model.runtime];
  return {
    category: 'models',
    mark: 'listed',
    version: primary?.label,
    size: primary ? bytes(primary.sizeBytes) : null,
    kindLabel: 'Model',
    source: runtime,
    license: model.license,
    updatedAt: model.updatedAt,
    name: model.family,
    icon: model.runtime,
    tags: [runtime, ...model.tags],
    description: model.description,
  };
};

/**
 * A model of the catalogue: its family, license and capabilities, and each
 * size with the nodes it fits.
 *
 * @param {ModelCardProps} props - The entry, what the target node has and is
 * pulling, and what Install does
 * @returns {Markup} The card
 */
export const ModelCard = ({
  model,
  installed,
  pulling,
  onInstall,
  target,
  selector,
  history,
  eligible,
  updated,
  inventory = [],
  remove,
  installOn,
}) => {
  const choices = model.variants.filter(
    (/** @type {any} */ v) => !eligible || eligible.includes(v.id)
  );
  const primary =
    choices.find((/** @type {any} */ v) => v.default) ?? choices[0];
  const source = model.sourceUrl;
  const entry = inventory.find(row => row.node.id === target?.id) ?? {
    node: target,
  };
  /**
   * @param {any} variant - Selected tag
   * @returns {string | null} The tag validation error, or null when the tag can be used.
   */
  const denial = variant =>
    target ? nodeRequirements(variant, entry).denied : null;
  const versions = html`<${Variants}
    ...${{ model, inventory, installed, pulling, onInstall, updated, denial }}
  />`;
  const { unavailable, message } = targetState(
    primary,
    installed?.has(`${model.runtime}:${primary?.id}`),
    Boolean(target && selector),
    { denial, entry }
  );

  const item = modelListing(model, primary);
  const action = html`<${ModelAction}
    ...${{ model, primary, installed, pulling, inventory, onInstall, selector, unavailable, message }}
  />`;

  return html`<${MarketplaceDetail}
    item=${item}
    action=${action}
    versions=${versions}
    history=${history}
    permissions=${html`<${ModelAccess} />`}
    requirements=${html`<${Requirements} ...${{ primary, inventory, versions }} />`}
    metadata=${html`<div class="stack">
      <a href=${source}
        >${model.runtime === 'mlx' ? 'Hugging Face' : 'Ollama'} ↗</a
      >
      ${model.downloads ? html`<span>${model.downloads.toLocaleString()} downloads</span>` : null}
      ${primary?.context ? html`<span>Context · ${primary.context}</span>` : null}
    </div>`}
  >
    ${versions}
    <${Installations} ...${{ inventory, remove, installOn, primary }} />
    ${!primary && 'No variant matches the current filters.'}
  <//>`;
};

/**
 * Describe runtime access separately from model features.
 * @returns {Markup} Markup for the model access.
 */
const ModelAccess = () => html`
  <h3>Capabilities and permissions</h3>
  <p>
    Runs on the selected node. Pulls use network access and local storage. Tool
    access depends on the agent configuration.
  </p>
`;

/**
 * @param {{primary:any,inventory:any[],versions:Markup}} props - Node reports for the suggested tag
 * @returns {Markup} Markup for the requirements, or no content when hidden.
 */
function Requirements({ primary, inventory, versions }) {
  const label = nodeLabels(inventory);
  return html`<p>
      Memory is estimated at default context. Disk space uses the node’s data
      volume, which may differ from model storage.
    </p>
    ${
      primary
        ? html`<strong
              >${primary.label} · ${bytes(primary.requiredBytes)} memory ·
              ${bytes(primary.sizeBytes)} disk</strong
            >
            ${inventory.map(row => html`<p>${label(row.node)} · ${nodeRequirements(primary, row).message}</p>`)}`
        : null
    }${versions}`;
}

/**
 * @param {{variant:any,inventory:any[]}} props - Catalogue size and node reports
 * @returns {Markup} Markup for the node summary.
 */
function FitSummary({ variant, inventory }) {
  const { fits, count } = summarizeFits(variant, inventory);
  if (!fits.length) {
    return DASH;
  }
  const label = `Fits ${count} of ${plural(fits.length, 'node')}`;
  const best = FITS[fits[0].level] ?? FITS.unknown;
  return html`<${NodeSummary} label=${label} tone=${best.tone}>
    ${fits.map(fit => html`<li key=${fit.nodeId}><${FitBadge} fit=${fit} /></li>`)}
  <//>`;
}

/**
 * @param {{label:string,tone?:Tone,children:Markup}} props - Summary and per-node list items
 * @returns {Markup} Markup for the toggletip.
 */
export function NodeSummary({ label, tone = 'neutral', children }) {
  return html`<${Toggletip}
    label=${label}
    triggerClass=${`badge ${tone}`}
    icon=${html`${label} <${Icon} name="down" />`}
  >
    <ul class="model-nodes" tabindex="0">
      ${children}
    </ul>
  <//>`;
}
