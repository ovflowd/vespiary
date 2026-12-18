import { ago, bytes, DASH } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { ActionsCell } from './row-actions.mjs';
import { ACTIONS_COLUMN, Badge, DataTable, Meter } from './ui.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/** How each fit reads on its badge, and its tone. */
const FITS = /** @type {Record<string, { text: string, tone: Tone }>} */ ({
  gpu: { text: 'GPU', tone: 'ok' },
  partial: { text: 'GPU + CPU', tone: 'warn' },
  cpu: { text: 'CPU only', tone: 'warn' },
  none: { text: 'too big', tone: 'danger' },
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
 * {{ variant: any, installed: boolean, onInstall?: () => Promise<unknown>, pulling?: boolean, denied?: string | null }}
 * props - The size, whether the target node has it, what Install does (none
 * for someone who may not), whether it is being pulled and why it cannot be
 * @returns {Markup} The row
 */
const VariantRow = ({ variant, installed, onInstall, pulling, denied }) => {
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
    <td>
      <code>${variant.id}</code>
      ${variant.default ? html` <span class="muted small">default</span>` : null}
    </td>
    <td class="num">${bytes(variant.sizeBytes)}</td>
    <td class="num">${bytes(variant.requiredBytes)}</td>
    <td>${variant.context ?? DASH}</td>
    <td>
      <div class="row">
        ${(variant.fits ?? []).map((/** @type {any} */ fit) => html`<${FitBadge} fit=${fit} />`)}
      </div>
    </td>
    <${ActionsCell}>${action}<//>
  </tr>`;
};

const VARIANT_COLUMNS = [
  'Size',
  { label: 'Download', class: 'num' },
  { label: 'Memory', class: 'num' },
  'Context',
  'Fits',
  ACTIONS_COLUMN,
];

/**
 * @typedef {object} ModelCardProps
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
 * Why a size cannot go on the target node: the catalogue weighs it only
 * against the nodes that can run its runtime.
 *
 * @param {any} model - The catalogue entry
 * @param {any} variant - The size
 * @param {{ id: string, name: string } | undefined} target - The node
 * @returns {string | null} The reason, or null when it can
 */
const installDenied = (model, variant, target) => {
  const runs = (variant.fits ?? []).some(
    (/** @type {any} */ fit) => fit.nodeId === target?.id
  );

  return !target || runs
    ? null
    : `${RUNTIME_LABELS[model.runtime] ?? model.runtime} does not run on ${target.name}`;
};

/**
 * A model of the catalogue: its family, license and capabilities, and each
 * size with the nodes it fits.
 *
 * @param {ModelCardProps} props - The entry, what the target node has and is
 * pulling, and what Install does
 * @returns {Markup} The card
 */
export const ModelCard = ({ model, installed, pulling, onInstall, target }) =>
  html`<${ItemCard}
    title=${model.family}
    subtitle=${`${RUNTIME_LABELS[model.runtime] ?? model.runtime} · ${model.license ?? 'license unknown'}`}
    aside=${html`<div class="row">
      ${model.tags.map((/** @type {string} */ tag) => html`<${Badge} plain=${true}>${tag}<//>`)}
    </div>`}
  >
    ${model.description ? html`<p class="muted small">${model.description}</p>` : null}
    <${DataTable} caption=${`${model.family} sizes`} columns=${VARIANT_COLUMNS}>
      ${model.variants.map(
        (/** @type {any} */ variant) =>
          html`<${VariantRow}
            variant=${variant}
            installed=${installed?.has(`${model.runtime}:${variant.id}`) ?? false}
            pulling=${pulling?.has(`${model.runtime}:${variant.id}`) ?? false}
            onInstall=${onInstall ? () => onInstall(variant) : undefined}
            denied=${installDenied(model, variant, target)}
          />`
      )}
    <//>
  <//>`;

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

const INSTALLED_COLUMNS = [
  'Model',
  'Runtime',
  { label: 'Size', class: 'num' },
  'Pulled',
  'Last used',
  ACTIONS_COLUMN,
];

/**
 * @typedef {object} InstalledModelsProps
 * @property {any} entry - A node's answer: its runtimes' models and pulls
 * @property {(runtime: string, model: any) => Promise<unknown>} [onUse] -
 * Makes a model the swarm's; none for someone who may not
 * @property {(runtime: string, model: any) => Promise<unknown>} [onRemove] -
 * Removes a model; none for someone who may not
 */

/**
 * The models a node has, with Use for the swarm and Remove, and its pulls.
 *
 * @param {InstalledModelsProps} props - The node's answer and the actions
 * @returns {Markup} The table
 */
export const InstalledModels = ({ entry, onUse, onRemove }) => {
  /** @type {{ runtime: string, model: any }[]} */
  const rows = entry.runtimes.flatMap((/** @type {any} */ runtime) =>
    runtime.models.map((/** @type {any} */ model) => ({
      runtime: runtime.runtime,
      model,
    }))
  );

  return html`<div class="stack">
    ${entry.pulls.map((/** @type {any} */ pull) => html`<${PullProgress} pull=${pull} />`)}
    ${
      rows.length === 0
        ? html`<p class="muted">No local models on ${entry.node.name} yet.</p>`
        : html`<${DataTable}
            caption=${`Models on ${entry.node.name}`}
            columns=${INSTALLED_COLUMNS}
          >
            ${rows.map(
              ({ runtime, model }) =>
                html`<tr>
                  <td>
                    <code>${model.name}</code>
                    ${model.loaded ? html` <${Badge} tone="info">in memory<//>` : null}
                  </td>
                  <td>${RUNTIME_LABELS[runtime] ?? runtime}</td>
                  <td class="num">${bytes(model.sizeBytes)}</td>
                  <td>${ago(model.modifiedAt)}</td>
                  <td>${model.lastUsedAt ? ago(model.lastUsedAt) : 'never'}</td>
                  <${ActionsCell}>
                    ${onUse ? html`<${ActionButton} class="small" label=${`Use for swarm: ${model.name}`} onClick=${() => onUse(runtime, model)}>Use for swarm<//>` : null}
                    ${onRemove && runtime === 'ollama' ? html`<${ActionButton} class="small danger" label=${`Remove ${model.name}`} onClick=${() => onRemove(runtime, model)}><${Icon} name="trash" />Remove<//>` : null}
                  <//>
                </tr>`
            )}
          <//>`
    }
  </div>`;
};
