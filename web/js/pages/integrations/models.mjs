import { useState } from 'preact/hooks';

import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { SearchField, SelectField } from '../../components/fields.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { FilterBar } from '../../components/list-controls.mjs';
import {
  InstalledModels,
  ModelCard,
} from '../../components/model-catalogue.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { usePoll, useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { loadSection, patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often a node is asked again while it pulls. */
const PULL_POLL_MS = 1500;

const RUNTIME_CHIPS = [
  { value: '', label: 'All' },
  { value: 'ollama', label: 'Ollama' },
  { value: 'mlx', label: 'MLX' },
];

const TAG_OPTIONS = [
  { value: '', label: 'Any' },
  { value: 'tools', label: 'Tools' },
  { value: 'thinking', label: 'Thinking' },
  { value: 'vision', label: 'Vision' },
  { value: 'embedding', label: 'Embedding' },
];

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
 * The models each node has, with its pulls' progress and Use and Remove.
 *
 * @param {{ nodes: any[], reload: () => Promise<void> }} props - The nodes'
 * answers and a reload
 * @returns {Markup} One card per node
 */
const NodeModels = ({ nodes, reload }) => {
  const admin = isAdmin();
  /**
   * Removes a model from a node, once confirmed.
   *
   * @param {any} entry - The node's answer
   * @returns {(runtime: string, model: any) => Promise<void>} The remover
   */
  const remover = entry => async (runtime, model) => {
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

  return nodes.map(
    entry =>
      html`<${Card} title=${entry.node.name}>
        ${
          entry.error
            ? html`<p class="muted">${entry.error}</p>`
            : html`<${InstalledModels}
                entry=${entry}
                onUse=${admin ? (/** @type {string} */ runtime, /** @type {any} */ model) => useForSwarm(nodes, runtime, model) : undefined}
                onRemove=${admin ? remover(entry) : undefined}
              />`
        }
      <//>`
  );
};

/**
 * The catalogue's query with the filters that are set.
 *
 * @param {Record<string, string>} filters - The search, runtime and tag
 * @returns {URLSearchParams} The query
 */
const catalogueQuery = filters =>
  new URLSearchParams(Object.entries(filters).filter(([, value]) => value));

/**
 * @typedef {object} CatalogueFiltersProps
 * @property {{ q: string, runtime: string, tag: string }} filters - What the
 * catalogue is narrowed to
 * @property {Record<string, (value: string) => void>} set - The setters
 * @property {number} count - How many models match
 * @property {any[]} nodes - The nodes that answered
 * @property {string} target - The node to install on
 */

/**
 * The catalogue's search, capability, runtime and the node to install on.
 *
 * @param {CatalogueFiltersProps} props - The filters, their setters, the
 * count and the nodes
 * @returns {Markup} The filters
 */
const CatalogueFilters = ({ filters, set, count, nodes, target }) =>
  html`<${FilterBar}
      label="Model filters"
      summary=${html`<span class="muted small">${plural(count, 'model')}</span>`}
    >
      <${SearchField}
        label="Search"
        value=${filters.q}
        onChange=${set.setQ}
        placeholder="coder, qwen3, vision…"
        maxLength=${200}
      />
      <${SelectField}
        label="Capability"
        value=${filters.tag}
        onChange=${set.setTag}
        options=${TAG_OPTIONS}
      />
      ${
        nodes.length > 1
          ? html`<${SelectField}
              label="Install on"
              value=${target}
              onChange=${set.setTarget}
              options=${nodes.map(entry => ({ value: entry.node.id, label: entry.node.name }))}
            />`
          : null
      }
    <//>
    <${FilterChips}
      label="Runtime"
      value=${filters.runtime}
      onChange=${set.setRuntime}
      chips=${RUNTIME_CHIPS}
    />`;

/**
 * The catalogue: search, filters, the node to install on, and a card per
 * model.
 *
 * @param {{ nodes: any[], reload: () => Promise<void> }} props - The nodes'
 * answers and a reload once a pull starts
 * @returns {Markup} The catalogue
 */
const Catalogue = ({ nodes, reload }) => {
  const [q, setQ] = useState('');
  const [runtime, setRuntime] = useState('');
  const [tag, setTag] = useState('');
  const [target, setTarget] = useState('');
  const catalogue = useResource(
    signal =>
      api.get(`/models/catalogue?${catalogueQuery({ q, runtime, tag })}`, {
        signal,
      }),
    [q, runtime, tag]
  );
  const reachable = nodes.filter(entry => !entry.error);
  const node =
    reachable.find(entry => entry.node.id === target) ?? reachable[0];
  const { installed, pulling } = modelsOn(node);
  /** @type {any[]} */
  const models = catalogue.data?.models ?? [];
  /**
   * Starts a pull of a size onto the chosen node.
   *
   * @param {any} model - The catalogue entry
   * @returns {(variant: any) => Promise<void>} The installer
   */
  const installer = model => async variant => {
    await api.post('/models/pull', {
      node: node.node.id,
      runtime: model.runtime,
      model: variant.id,
    });
    toast(`Pulling ${variant.id} onto ${node.node.name}.`, 'ok');
    await reload();
  };

  return html`<div class="stack">
    <${CatalogueFilters}
      filters=${{ q, runtime, tag }}
      set=${{ setQ, setRuntime, setTag, setTarget }}
      count=${models.length}
      nodes=${reachable}
      target=${node?.node.id ?? ''}
    />
    <${ErrorNotice} error=${catalogue.error} retry=${catalogue.reload} />
    <${Loaded}
      loading=${catalogue.loading}
      empty=${models.length === 0}
      fallback=${html`<${Card}><${Empty} title="No model matches" /><//>`}
    >
      <div class="model-grid">
        ${models.map(
          model =>
            html`<${ModelCard}
              model=${model}
              installed=${installed}
              pulling=${pulling}
              onInstall=${isAdmin() && node ? installer(model) : undefined}
              target=${node?.node}
            />`
        )}
      </div>
    <//>
    <p class="muted small">
      Sizes as of ${catalogue.data?.refreshedAt ?? '…'}. Memory is an estimate
      at the default context.
    </p>
  </div>`;
};

/**
 * The model browser: the models each node has, and a catalogue of popular
 * Ollama and MLX models with what fits each node, to install with a click.
 *
 * @returns {Markup} The panel
 */
export const ModelsPanel = () => {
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
    <section class="stack" aria-label="Installed models">
      <div class="row between">
        <h2>Installed</h2>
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
    </section>
    <section class="stack" aria-label="Catalogue">
      <h2>Catalogue</h2>
      <${Catalogue} nodes=${nodes} reload=${reload} />
    </section>
  </div>`;
};
