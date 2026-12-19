import { useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { SelectField } from '../../components/fields.mjs';
import {
  Marketplace,
  browseQuery,
  changeFilter,
  catalogueHref,
} from '../../components/marketplace.mjs';
import {
  InstalledModels,
  ModelCard,
  RUNTIME_LABELS,
} from '../../components/model-catalogue.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, plural } from '../../lib/format.mjs';
import { usePoll, useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { browse, variantTags } from '../../lib/marketplace.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { location } from '../../lib/router.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often a node is asked again while it pulls. */
const PULL_POLL_MS = 1500;

/**
 * What a node has and is pulling, by `<runtime>:<name>`.
 *
 * @param {any} entry - The node's answer, if any
 * @returns {{ installed: Set<string>, pulling: Set<string> }} The models
 */
const modelsOn = entry => ({
  installed: new Set(
    (entry?.runtimes ?? []).flatMap((/** @type {any} */ runtime) =>
      runtime.models.map(
        (/** @type {any} */ model) => `${runtime.runtime}:${model.name}`
      )
    )
  ),
  pulling: new Set(
    (entry?.pulls ?? [])
      .filter((/** @type {any} */ pull) => pull.state === 'running')
      .map((/** @type {any} */ pull) => `${pull.runtime}:${pull.model}`)
  ),
});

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
 * @param {()=>Promise<void>} reload - Refreshes the list
 * @returns {(runtime: string, model: any) => Promise<void>} The remover
 */
const remover = (entry, reload) => async (runtime, model) => {
  const sure = await confirmAction({
    title: `Remove ${model.name}?`,
    body: `It is deleted from ${entry.node.name}. Jobs that ask for it fail until it is pulled again.`,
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

/**
 * The models each node has, with its pulls' progress and Use and Remove.
 *
 * @param {{ nodes: any[], reload: () => Promise<void> }} props - The nodes'
 * answers and a reload
 * @returns {Markup} One card per node
 */
const NodeModels = ({ nodes, reload }) => {
  const admin = isAdmin();
  return nodes.map(
    entry =>
      html`<${Card} title=${entry.node.name}>
        ${
          entry.error
            ? html`<p class="muted">${entry.error}</p>`
            : html`<${InstalledModels}
                entry=${entry}
                onUse=${admin ? (/** @type {string} */ runtime, /** @type {any} */ model) => useForSwarm(nodes, runtime, model) : undefined}
                onRemove=${admin ? remover(entry, reload) : undefined}
              />`
        }
      <//>`
  );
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
  fit: { label: 'Memory', values: { '': 'Any', yes: 'Fits this node' } },
  state: {
    label: 'Status',
    values: { '': 'All', installed: 'Installed here' },
  },
  sort: {
    label: 'Sort',
    values: { '': 'Popular', newest: 'Newest', name: 'Name', size: 'Size' },
  },
};
const compact = new Intl.NumberFormat('en', { notation: 'compact' });

/**
 * Project a family onto the target node while counting installs across nodes.
 * @param {any} model - Catalogue family
 * @param {any[]} nodes - Inventory
 * @param {any} node - Selected node
 * @returns {import('../../lib/marketplace.mjs').Listing} Searchable entry
 */
const modelListing = (model, nodes, node) => {
  const installed = modelsOn(node).installed;
  const sizes = model.variants.map((/** @type {any} */ variant) => ({
    id: variant.id,
    tags: variantTags(model.tags, variant),
    sizeBytes: variant.sizeBytes,
    installed: installed.has(`${model.runtime}:${variant.id}`),
    fits: variant.fits.some(
      (/** @type {any} */ fit) =>
        fit.nodeId === node?.node.id &&
        ['gpu', 'partial', 'cpu'].includes(fit.level)
    ),
  }));
  const local = familyNodes(model, nodes);
  const count = local.filter(entry =>
    entry.runtimes.some((/** @type {any} */ r) => r.models.length)
  ).length;
  const recent = Date.parse(model.updatedAt);
  const popularity = compact.format(model.downloads);
  const downloads = sizes.map((/** @type {any} */ size) => size.sizeBytes);
  const range = [...new Set([Math.min(...downloads), Math.max(...downloads)])]
    .map(bytes)
    .join(' – ');
  return {
    id: model.name,
    name: model.family,
    category: model.runtime,
    icon: model.runtime,
    description: model.description ?? '',
    tags: [RUNTIME_LABELS[model.runtime], ...model.tags],
    count,
    recent,
    downloads: model.downloads,
    sizes,
    meta: count
      ? `${range} · Installed on ${plural(count, 'node')}`
      : `${range} · ${popularity} downloads`,
  };
};

/**
 * @param {any} model - Catalogue family
 * @param {any[]} nodes - Inventory
 * @returns {any[]} Matching installations and transfers
 */
const familyNodes = (model, nodes) => {
  const ids = new Set(model.variants.map((/** @type {any} */ v) => v.id));
  return nodes.map(entry => ({
    ...entry,
    runtimes: entry.runtimes
      .filter((/** @type {any} */ r) => r.runtime === model.runtime)
      .map((/** @type {any} */ r) => ({
        ...r,
        models: r.models.filter((/** @type {any} */ m) => ids.has(m.name)),
      })),
    pulls: entry.pulls.filter(
      (/** @type {any} */ p) => p.runtime === model.runtime && ids.has(p.model)
    ),
  }));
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
    body: `Download ${bytes(variant.sizeBytes)} to ${node.node.name} (${node.node.id}).`,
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
 * @param {{reachable:any[],node:any}} props - Available targets
 * @returns {Markup} Node selector
 */
const NodeSelector = ({ reachable, node }) =>
  reachable.length
    ? html`<${SelectField}
        label="Install on"
        value=${node?.node.id ?? ''}
        onChange=${changeFilter('node')}
        options=${[...(node ? [] : [{ value: '', label: 'Target unavailable. Choose a node' }]), ...reachable.map(entry => ({ value: entry.node.id, label: entry.node.name }))]}
      />`
    : html`<span class="muted">No reachable node</span>`;

/** @param {AbortSignal} signal - Cancellation signal */
const loadCatalogue = signal => api.get('/models/catalogue', { signal });

/**
 * @param {{ nodes:any[], reload:()=>Promise<void>, name?:string }} props - Inventory and selected family
 * @returns {Markup} Catalogue or family details
 */
const Catalogue = ({ nodes, reload, name }) => {
  const query = browseQuery(location.value.query, RUNTIME_LABELS, FILTERS);
  const catalogue = useResource(loadCatalogue, []);
  const reachable = nodes.filter(entry => !entry.error);
  const node = query.has('node')
    ? reachable.find(entry => entry.node.id === query.get('node'))
    : reachable[0];
  const { installed, pulling } = modelsOn(node);
  /** @type {any[]} */
  const models = catalogue.data?.models ?? [];
  const target = html`<${NodeSelector} reachable=${reachable} node=${node} />`;
  const model = models.find(item => item.name === name);
  const entries = model ? [modelListing(model, nodes, node)] : [];
  const eligible = browse(entries, query)[0]?.sizes ?? [];
  return html`<${ErrorNotice}
      error=${catalogue.error}
      retry=${catalogue.reload}
    />
    ${
      name
        ? html`<a href=${catalogueHref(PATH, query)}>← Back to models</a>
            <${Loaded}
              loading=${catalogue.loading}
              empty=${!model}
              fallback=${html`<${Empty} title="Model not found" />`}
            >
              ${
                model
                  ? html`<${ModelCard}
                      model=${model}
                      eligible=${eligible.map(size => size.id)}
                      installed=${installed}
                      pulling=${pulling}
                      target=${node?.node}
                      selector=${target}
                      updated=${model.updatedAt}
                      onInstall=${isAdmin() && node ? installer(node, model, reload) : undefined}
                      inventory=${familyNodes(model, nodes)}
                      remove=${isAdmin() ? (/** @type {any} */ entry) => remover(entry, reload) : undefined}
                    />`
                  : null
              }
            <//>`
        : html`<${Marketplace}
            path=${PATH}
            paginated=${true}
            items=${models.map(item => modelListing(item, nodes, node))}
            loading=${catalogue.loading}
            target=${target}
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

/**
 * The model browser: the models each node has, and a catalogue of popular
 * Ollama and MLX models with what fits each node, to install with a click.
 *
 * @param {{name?:string}} props - Selected model
 * @returns {Markup} The panel
 */
export const ModelsPanel = ({ name }) => {
  const answer = useResource(signal => api.get('/models', { signal }), []);
  const [fresh, setFresh] = useState(/** @type {Record<string, any>} */ ({}));
  /** @type {any[]} */
  const nodes = (answer.data?.nodes ?? []).map(
    (/** @type {any} */ entry) => fresh[entry.node.id] ?? entry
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
      for (const id of pulling) {
        const body = await api.get(
          `/models?${new URLSearchParams({ node: id })}`,
          { signal }
        );
        const [entry] = body.nodes;

        setFresh(known => ({ ...known, [id]: entry }));
      }
    },
    pulling.length > 0 ? PULL_POLL_MS : null,
    [pulling.join(' ')]
  );

  return html`<div class="stack">
    <${ErrorNotice} error=${answer.error} retry=${answer.reload} />
    ${
      name
        ? null
        : html`<${Disclosure}
            label="Installed models"
            open=${pulling.length > 0}
            card=${true}
          >
            <div class="row between">
              <h2>Local inventory</h2>
              <${CliCommands}
                commands=${['vespiary models ls', 'vespiary models search coder', 'vespiary models pull <model> --node <id>']}
              />
            </div>
            <${Loaded}
              loading=${answer.loading}
              empty=${nodes.length === 0}
              fallback=${html`<${Card}><${Empty} title="No node runs agents" /><//>`}
            >
              <${NodeModels} nodes=${nodes} reload=${reload} />
            <//>
          <//>`
    }
    <section class="stack" aria-label="Catalogue">
      <${Catalogue} nodes=${nodes} reload=${reload} name=${name} />
    </section>
  </div>`;
};
