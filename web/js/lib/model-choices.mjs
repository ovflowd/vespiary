import { api } from './api.mjs';
import { useResource } from './hooks.mjs';
import { loadSection } from './settings.mjs';

/** @typedef {{name:string,disabledEfforts?:Record<string,string>,defaultEffort?:string,label?:string,description?:string,disabledReason?:string,efforts?:string[],context?:number|null}} Choice */
/** @typedef {{provider?:string,defaultEffort?:string,models:Choice[],efforts:string[],preferredModels?:string[]}} Catalogue */

const LATEST_COUNT = 5;

/**
 * Split before searching so a match never changes groups. Saved custom IDs
 * stay selectable even when discovery omits them.
 * @param {Catalogue|undefined} list - Catalogue in provider order
 * @param {string} value - Current ID
 * @param {string} query - Filter
 * @returns {{label:string,models:Choice[]}[]} Nonempty groups
 */
export const modelGroups = (list, value, query) => {
  const rows = new Map(list?.models.map(model => [model.name, model]));
  for (const name of [...(list?.preferredModels ?? []), value]) {
    if (name && !rows.has(name)) {
      rows.set(name, { name });
    }
  }
  const models = [...rows.values()];
  const search = query.trim().toLowerCase();
  return [
    { label: 'Latest', models: models.slice(0, LATEST_COUNT) },
    { label: 'Older', models: models.slice(LATEST_COUNT) },
  ]
    .map(group => ({
      ...group,
      models: group.models.filter(model =>
        [model.name, model.label, model.description].some(text =>
          text?.toLowerCase().includes(search)
        )
      ),
    }))
    .filter(group => group.models.length);
};

/**
 * Keep the requested effort when possible and avoid increasing it on a switch.
 * @param {Catalogue|undefined} list - Provider capabilities
 * @param {string} model - Destination ID
 * @param {string} level - Current effort
 * @returns {string} A supported effort or the default
 */
export const modelEffort = (list, model, level) => {
  const state = display(list, model, level);
  const levels = new Set(state.levels.filter(item => !state.disabled[item]));
  if (levels.has(level)) {
    return level;
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  return (
    order
      .slice(0, Math.max(0, order.indexOf(level)))
      .findLast(item => levels.has(item)) ?? ''
  );
};

/**
 * Restrict installed models to the selected node when one is pinned.
 * @param {string} provider - Empty for swarm default
 * @param {string} node - Optional node affinity
 * @param {boolean} refresh - Ask for fresh discovery
 * @returns {Promise<Catalogue>} Choices
 */
export const choices = async (provider, node, refresh) => {
  let id = provider;
  if (!id) {
    const swarm = await loadSection('swarm');
    id = swarm.value.provider;
  }
  const local = ['ollama', 'mlx'].includes(id);
  const [info, cluster] = await Promise.all([
    api
      .get(
        `/providers/${encodeURIComponent(id)}/models${refresh ? '?refresh=1' : ''}`
      )
      .catch(() => null),
    local
      ? api
          .get(node ? `/models?node=${encodeURIComponent(node)}` : '/models')
          .catch(() => null)
      : null,
  ]);
  return combine(info ?? {}, cluster ?? {}, node, id);
};

/**
 * @param {any} info - Provider models
 * @param {any} cluster - Marketplace installations
 * @param {string} node - Affinity
 * @param {string} id - Provider
 * @returns {Catalogue} Merged listing
 */
const combine = (info, cluster, node, id) => {
  const local = ['ollama', 'mlx'].includes(id);
  const models = new Map();
  if (!local || !node) {
    for (const model of info.models ?? []) {
      models.set(model.name, model);
    }
  }
  for (const entry of cluster.nodes ?? []) {
    if (node && entry.node.id !== node) {
      continue;
    }
    for (const runtime of entry.runtimes ?? []) {
      if (runtime.runtime === id) {
        for (const model of runtime.models) {
          models.set(model.name, model);
        }
      }
    }
  }
  return {
    provider: id,
    defaultEffort: info.defaultEffort,
    preferredModels: info.preferredModels,
    efforts: info.efforts ?? [],
    models: [...models.values()],
  };
};

/**
 * Custom ids have no catalogue row. Mirror the exclusions in config/effort,
 * never adding levels the provider did not advertise.
 * @param {Catalogue|undefined} list - Provider defaults
 * @param {string} value - Custom id
 * @returns {string[]} Permitted fallback levels
 */
const fallbackLevels = (list, value) => {
  const levels = list?.efforts ?? [];
  if (list?.provider === 'codex' && /^gpt-4/i.test(value)) {
    return [];
  }
  if (list?.provider !== 'claude') {
    return levels;
  }
  if (/haiku-4|claude-3|sonnet-4-5/i.test(value)) {
    return [];
  }
  if (/opus-4-5/i.test(value)) {
    return levels.filter(level => ['low', 'medium', 'high'].includes(level));
  }
  return /(?:opus|sonnet)-4-6/i.test(value)
    ? levels.filter(level => level !== 'xhigh')
    : levels;
};

/**
 * @param {Catalogue|undefined} list - Discovered capabilities
 * @param {string} value - Selected id
 * @param {string} level - Current effort
 * @returns {{name:string,levels:string[],disabled:Record<string,string>,defaultLevel:string,chosen:boolean,index:number}} Visible choices, the default empty when nothing says which it is
 */
export const display = (list, value, level) => {
  const selected = list?.models.find(m => m.name === value);
  const levels = selected?.efforts ?? fallbackLevels(list, value);
  const disabled = selected?.disabledEfforts ?? {};
  const available = levels.filter(item => !disabled[item]);
  /** @param {(string|undefined)[]} options - Levels by preference */
  const first = (...options) =>
    options.find(item => item && available.includes(item)) ?? '';
  const defaultLevel = first(selected?.defaultEffort, list?.defaultEffort);
  const known = first(level, defaultLevel);
  return {
    levels: available.length ? levels : [],
    disabled,
    defaultLevel,
    chosen: Boolean(known),
    index: Math.max(0, levels.indexOf(known || first('medium', available[0]))),
    name: selected?.label || value || 'Provider default',
  };
};

/**
 * The effort a job gets when it names neither model nor effort, as the queue
 * resolves it. Unknown when that depends on the node that takes the job.
 * @param {any} swarm - Swarm settings, if loaded
 * @param {any} overrides - The project's agent defaults
 * @param {Record<string,string>} job - Provider, model and pinned node
 * @returns {string|undefined} The level, or nothing when none is configured
 */
export const inheritedEffort = (swarm, overrides, job) => {
  if (!swarm || job.model) {
    return undefined;
  }
  const provider = job.provider || swarm.provider;
  const project = overrides?.[provider]?.effort;
  const base = provider === swarm.provider ? swarm.effort : undefined;
  /** @type {string[]} */
  const efforts = (swarm.nodeModels ?? [])
    .filter(
      (/** @type {any} */ row) =>
        row.provider === provider &&
        (!job.nodeAffinity || row.nodeId === job.nodeAffinity)
    )
    .map((/** @type {any} */ row) => row.effort ?? base);
  if (project || job.nodeAffinity) {
    return project ?? efforts[0] ?? base;
  }
  return efforts.every(effort => effort === base) ? base : undefined;
};

/**
 * @param {{open:boolean,catalogue?:Catalogue,provider:string,node:string,refresh:number,value:string,level:string,defaultEffort?:string}} state - Picker state
 * @returns {ReturnType<typeof display> & {list?:Catalogue,loading:boolean}} Available controls
 */
export const useListing = ({
  open,
  catalogue,
  provider,
  node,
  refresh,
  value,
  level,
  defaultEffort,
}) => {
  const { data, loading } = useResource(async () => {
    if (!open || catalogue) {
      return undefined;
    }
    const result = await choices(provider, node, refresh > 0);
    return { provider, node, result };
  }, [open, provider, node, refresh, Boolean(catalogue)]);
  const current = data && data.provider === provider && data.node === node;
  const discovered = current ? data.result : undefined;
  const listed = catalogue ? { provider, ...catalogue } : discovered;
  const list = listed && defaultEffort ? { ...listed, defaultEffort } : listed;
  return {
    list,
    loading: !catalogue && loading,
    ...display(list, value, level),
  };
};

const families = new Map([
  ['gpt', 'GPT'],
  ['mlx', 'MLX'],
  ['llama', 'Llama'],
  ['qwen', 'Qwen'],
  ['deepseek', 'DeepSeek'],
  ['claude', 'Claude'],
  ['grok', 'Grok'],
]);

/**
 * Format catalogue IDs without changing the value sent to the provider.
 * @param {string} provider - Agent id
 * @param {string} id - Model id or alias
 * @returns {string} Display name
 */
export const prettyModelName = (provider, id) => {
  if (!id) {
    return provider ? 'Provider default' : 'Swarm default';
  }
  const name =
    provider === 'claude' && /^(opus|sonnet|haiku|fable)\b/i.test(id)
      ? `claude-${id}`
      : id;
  return name
    .replace(/^(claude-\w+|gpt)-(\d+)-(\d+)\b/i, '$1-$2.$3')
    .split(/[-_: /]+/)
    .map(word =>
      word
        .replace(
          /^[a-z]+/i,
          part =>
            families.get(part.toLowerCase()) ??
            part[0].toUpperCase() + part.slice(1)
        )
        .replace(/(\d)b$/i, '$1B')
    )
    .join(' ')
    .replace(/^GPT (?=\d)/, 'GPT-');
};
