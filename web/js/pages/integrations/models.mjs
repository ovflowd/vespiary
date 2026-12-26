import { useRef, useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Icon } from '../../components/icons.mjs';
import {
  Marketplace,
  browseQuery,
  changeFilter,
  MarketBack,
} from '../../components/marketplace.mjs';
import {
  ModelCard,
  RUNTIME_LABELS,
  nodeLabels,
  FITS,
} from '../../components/model-catalogue.mjs';
import { InstalledModels } from '../../components/model-inventory.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { browse } from '../../lib/marketplace.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location } from '../../lib/router.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { usePoll } from '../../lib/use-poll.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { Activity } from './activity.mjs';
import {
  modelListing,
  modelsOn,
  familyNodes,
  loadNodeModels,
} from './families.mjs';
import { ModelAction } from './model-action.mjs';

/**
 * @typedef {{
 * name: string;
 * family: string;
 * runtime: string;
 * tags: string[];
 * updatedAt: string;
 * downloads: number;
 * description?: string;
 * variants: {id: string; tags?: string[]; sizeBytes: number;
 * fits: {nodeId: string; level: string}[]}[]
 * }} CatalogueModel
 */
/** @import { Resource, Markup } from '../../types.d.ts' */
/**
 * @typedef {{node: {id: string; name: string}; runtimes: {runtime: string;
 * supported?: boolean; models: {name: string; loaded?: boolean}[]}[]; pulls:
 * {runtime: string; model: string; state: string}[]; error?: string}} ModelNode
 */
/**
 * @typedef {{nodes: ModelNode[]}} ModelInventory
 */
/**
 * @import {
 *   Choose,
 *   InventoryRow,
 * } from '../../components/model-inventory.mjs'
 */

/** How often a node is asked again while it pulls. */
const PULL_POLL_MS = 1500;
const PULL_RETRY_MAX_MS = 30000;

/** @typedef {{entry?:any,error?:Error,retryAt:number,delay:number}} PullReport */

/**
 * Makes a model the swarm's on every node, once confirmed: the dialog names
 * the model it replaces and the nodes that lack the new one.
 *
 * @param {any[]} nodes - Every node's answer
 * @param {string} runtime - The model's runtime
 * @param {any} model - The model
 * @returns {Promise<void>}
 */
const useForSwarm = async (nodes, runtime, model) => {
  const swarm = await loadSection('swarm');
  const current = [swarm.value.provider, swarm.value.model]
    .filter(Boolean)
    .join(':');
  const lacking = nodes
    .filter(entry => !modelsOn(entry).installed.has(`${runtime}:${model.name}`))
    .map(entry => entry.node.name);
  const sure = await confirmAction({
    title: `Use ${model.name} for the swarm?`,
    body: [
      `The swarm runs ${current || 'its default'} now, on every node.`,
      lacking.length > 0
        ? `${lacking.join(', ')} ${lacking.length === 1 ? 'does' : 'do'} not have ${model.name}: swarm jobs there fail until it is pulled.`
        : `Every node has ${model.name}.`,
    ].join(' '),
    confirmLabel: 'Use for swarm',
  });

  if (!sure) {
    return;
  }

  await patchSection(
    'swarm',
    { provider: runtime, model: model.name, effort: null },
    swarm.version
  );
  toast(`The swarm now runs ${model.name}.`, 'ok');
};

/**
 * Removes a model from a node, once confirmed.
 *
 * @param {any} entry - The node's answer
 * @param {any[]} nodes - Every node's answer
 * @param {()=>Promise<void>} reload - Refreshes the list
 * @returns {(runtime: string, model: any) => Promise<void>} The remover
 */
const remover = (entry, nodes, reload) => async (runtime, model) => {
  const sure = await confirmAction({
    title: `Remove ${model.name}?`,
    body: `It is deleted from ${nodeLabels(nodes)(entry.node)}. Jobs that ask for it fail until it is pulled again.`,
    confirmLabel: 'Remove',
    danger: true,
  });

  if (!sure) {
    return;
  }

  await api.post('/models/remove', {
    node: entry.node.id,
    runtime,
    model: model.name,
  });
  toast(`Removed ${model.name}.`, 'ok');
  await reload();
};

const PATH = '/integrations/models';
const FILTERS = {
  tag: {
    label: 'Capability',
    values: {
      '': 'Any',
      tools: 'Tools',
      vision: 'Vision',
      thinking: 'Thinking',
      embedding: 'Embedding',
    },
  },
  size: {
    label: 'Download',
    values: {
      '': 'Any',
      small: 'Under 4 GB',
      medium: '4 to <16 GB',
      large: '16 GB or more',
    },
  },
  fit: { label: 'Memory fit', values: { '': 'Any', yes: 'Fits' } },
  state: {
    label: 'Status',
    values: { '': 'All', installed: 'Installed' },
  },
  sort: {
    label: 'Sort',
    values: { '': 'Popular', newest: 'Newest', name: 'Name', size: 'Size' },
  },
};
/**
 * Starts a pull of a size onto the chosen node.
 *
 * @param {any} node - Target node
 * @param {any} model - The catalogue entry
 * @param {()=>Promise<void>} reload - Refresh inventory
 * @returns {(variant: any) => Promise<void>} The installer
 */
const installer = (node, model, reload) => async variant => {
  const sure = await confirmAction({
    title: `Install ${variant.id}?`,
    body: `Download ${bytes(variant.sizeBytes)} to ${node.node.name}.`,
    confirmLabel: 'Install',
  });
  if (!sure) {
    return;
  }
  await api.post('/models/pull', {
    node: node.node.id,
    runtime: model.runtime,
    model: variant.id,
  });
  toast(`Pulling ${variant.id} onto ${node.node.name}.`, 'ok');
  await reload();
};

/**
 * @param {{reachable:any[],node:any,variant?:any}} props - Available targets
 * @returns {Markup} Node selector
 */
const NodeSelector = ({ reachable, node, variant }) => {
  if (!reachable.length) {
    return html`<span class="muted">No reachable node</span>`;
  }
  const options = node
    ? []
    : [{ value: '', label: 'Target unavailable. Choose a node' }];
  const nameOf = nodeLabels(reachable);
  for (const entry of reachable) {
    const { id } = entry.node;
    const label = nameOf(entry.node);
    const fit = variant?.fits?.find(
      (/** @type {any} */ row) => row.nodeId === id
    );
    const status = fit ? (FITS[fit.level]?.text ?? 'unknown') : 'unsupported';
    options.push({
      value: id,
      label: variant ? `${label} · ${status}` : label,
    });
  }
  return html`<${SelectField}
    label="Install on"
    value=${node?.node.id ?? ''}
    onChange=${changeFilter('node')}
    options=${options}
  />`;
};

/** @param {any} model - Selected model
 * @param {any[]} nodes - Inventory
 * @param {any} node - Selected target
 * @param {URLSearchParams} query - Browse filters
 * @returns {string[]} The eligible model size identifiers
 */
function eligibleTags(model, nodes, node, query) {
  const entries = model ? [modelListing(model, nodes, node)] : [];
  return browse(entries, query)[0]?.sizes?.map(size => size.id) ?? [];
}

/**
 * @param {AbortSignal} signal - Cancellation signal
 * @returns {Promise<{models: CatalogueModel[]; refreshedAt: string}>} The
 * catalogue of models available for download
 */
const loadCatalogue = signal => api.get('/models/catalogue', { signal });

/**
 * @param {{ nodes:any[], reload:()=>Promise<void>, name?:string }} props - Inventory and selected family
 * @returns {Markup} Catalogue or family details
 */
const Catalogue = ({ nodes, reload, name }) => {
  const raw = location.value.query;
  const query = browseQuery(raw, RUNTIME_LABELS, FILTERS);

  const catalogue = useResource(loadCatalogue, []);
  const { error, reload: retry } = catalogue;
  const reachable = nodes.filter(entry => !entry.error);
  const node = query.has('node')
    ? reachable.find(entry => entry.node.id === query.get('node'))
    : reachable[0];
  const { installed, pulling } = modelsOn(node);
  /** @type {any[]} */
  const models = catalogue.data?.models ?? [];

  const model = models.find(item => item.name === name);
  return html`<${ErrorNotice} error=${error} retry=${retry} />
    ${
      name
        ? html`<${MarketBack} models />
            <${Loaded}
              loading=${catalogue.loading}
              skeleton=${html`<${SkeletonCard} label="Loading model" />`}
              empty=${!model}
              fallback=${html`<${Empty} title="Model not found" />`}
            >
              ${
                model
                  ? html`<${ModelCard}
                      model=${model}
                      eligible=${eligibleTags(model, nodes, node, query)}
                      installed=${installed}
                      pulling=${pulling}
                      target=${node?.node}
                      selector=${(/** @type {any} */ variant) => html`<${NodeSelector} reachable=${reachable} node=${node} variant=${variant} />`}
                      history=${isAdmin() ? html`<${Activity} category="models" names=${model.variants.map((/** @type {any} */ v) => v.id)} q="" receipts=${[]} />` : null}
                      updated=${model.updatedAt}
                      onInstall=${isAdmin() && node ? installer(node, model, reload) : undefined}
                      installOn=${isAdmin() ? (/** @type {any} */ entry, /** @type {any} */ variant) => installer(entry, model, reload)(variant) : undefined}
                      inventory=${familyNodes(model, nodes)}
                      remove=${isAdmin() ? (/** @type {any} */ entry) => remover(entry, nodes, reload) : undefined}
                    />`
                  : null
              }
            <//>`
        : html`<${Marketplace}
            path=${PATH}
            paginated=${true}
            items=${models.map(item => modelListing(item, nodes, query.has('node') ? node : undefined))}
            loading=${catalogue.loading}
            compact=${true}
            categories=${RUNTIME_LABELS}
            filters=${FILTERS}
            categoryLabel="Runtime"
          />`
    }
    <p class="muted small">
      Sizes as of ${catalogue.data?.refreshedAt ?? '…'}. Memory is an estimate
      at the default context.
    </p> `;
};

/** Merge in newer reports while transfers are running.
 * @returns {{
 * answer: Resource<ModelInventory> & {replace: (value: ModelInventory) =>
 * void};
 * nodes: ModelNode[];
 * reload: () => Promise<void>;
 * fresh: Record<string, PullReport>
 * }} The inventory resource, node data, refresh function, and pull progress
 */
export const useModelInventory = () => {
  const answer = useResource(signal => api.get('/models', { signal }), []);
  const [fresh, setFresh] = useState(
    /** @type {Record<string, PullReport>} */ ({})
  );
  /** @type {any[]} */
  const nodes = (answer.data?.nodes ?? []).map(
    (/** @type {any} */ entry) => fresh[entry.node.id]?.entry ?? entry
  );
  const pulling = nodes
    .filter(entry =>
      entry.pulls.some((/** @type {any} */ pull) => pull.state === 'running')
    )
    .map(entry => entry.node.id);
  /**
   * Asks every node again, dropping the pulling nodes' newer answers.
   *
   * @returns {Promise<void>}
   */
  const reload = async () => {
    await answer.reload();
    setFresh({});
  };

  usePoll(
    async (/** @type {AbortSignal} */ signal) => {
      const due = pulling.filter(id => (fresh[id]?.retryAt ?? 0) <= Date.now());
      if (!due.length) {
        return;
      }
      const reports = await Promise.all(
        due.map(async id => {
          try {
            const entry = await loadNodeModels(id, signal);
            return [id, { entry, retryAt: 0, delay: 0 }];
          } catch (error) {
            const delay = Math.min(
              (fresh[id]?.delay || PULL_POLL_MS) * 2,
              PULL_RETRY_MAX_MS
            );
            return [
              id,
              {
                entry: fresh[id]?.entry,
                error:
                  error instanceof Error ? error : new Error(String(error)),
                retryAt: Date.now() + delay,
                delay,
              },
            ];
          }
        })
      );
      if (!signal.aborted) {
        setFresh(known => ({ ...known, ...Object.fromEntries(reports) }));
      }
    },
    pulling.length > 0 ? PULL_POLL_MS : null,
    [pulling.join(' ')]
  );

  return { answer, nodes, reload, fresh };
};
/**
 * @param {{nodes:any[],fresh:Record<string, PullReport>}} props - Pull polling reports
 * @returns {Markup[]} Error notices for nodes whose pull progress is being
 * retried
 */
const PullErrors = ({ nodes, fresh }) =>
  nodes.map(
    entry =>
      html`<${ErrorNotice}
        key=${entry.node.id}
        error=${fresh[entry.node.id]?.error}
        title=${`Retrying pull progress on ${nodeLabels(nodes)(entry.node)}`}
      />`
  );

/**
 * The model browser: the models each node has, and a catalogue of popular
 * Ollama and MLX models with what fits each node, to install with a click.
 *
 * @param {{name?:string}} props - Selected model
 * @returns {Markup} The panel
 */
export const ModelsPanel = ({ name }) => {
  const { answer, nodes, reload, fresh } = useModelInventory();
  const [dialog, show] = useState(
    /** @type {{action:string,row?:InventoryRow}|null} */ (null)
  );
  const library = useRef(/** @type {HTMLElement|null} */ (null));
  const admin = isAdmin();
  const nodeId = location.value.query.get('node') ?? '';
  /** @type {Choose} */
  const choose = (action, row) =>
    action === 'Use for swarm'
      ? useForSwarm(nodes, row.runtime, row)
      : show({ action, row });
  return html`<div class="stack">
    ${
      !name &&
      html`<${SectionHeader}
        description="Models that run on your own nodes, and which of them fit."
      >
        <${CliCommands}
          commands=${['vespiary models ls', 'vespiary models search coder', 'vespiary models pull <model> --node <id>']}
        />
        ${admin && html`<button type="button" class="primary" onClick=${() => show({ action: 'Pull model' })}><${Icon} name="plus" />Pull model</button>`}
        <button
          type="button"
          onClick=${() => {
            library.current?.focus();
            library.current?.scrollIntoView();
          }}
        >
          Browse library
        </button>
      <//>`
    }
    <${ErrorNotice} error=${answer.error} retry=${answer.reload} />
    <${PullErrors} nodes=${nodes} fresh=${fresh} />
    ${
      !name &&
      html`<${Loaded}
        loading=${answer.loading}
        skeleton=${html`<${SkeletonCard} label="Loading installed models" count=${2} />`}
      >
        <${InstalledModels}
          ...${{ nodes, nodeId, choose, admin }}
          select=${changeFilter('node')}
          install=${() => show({ action: 'Install on…' })}
        />
      <//>`
    }
    ${dialog && html`<${ModelAction} ...${{ ...dialog, nodes, nodeId, reload }} close=${() => show(null)} remove=${(/** @type {any} */ entry, /** @type {InventoryRow} */ row) => remover(entry, nodes, reload)(row.runtime, row)} />`}
    <section class="stack" aria-label="Catalogue">
      ${!name && html`<h2 tabindex="-1" ref=${library}>Model library</h2>`}
      <${Catalogue} nodes=${nodes} reload=${reload} name=${name} />
    </section>
  </div>`;
};
