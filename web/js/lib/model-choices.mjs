import { api } from './api.mjs';
import { useResource } from './hooks.mjs';
import { loadSection } from './settings.mjs';

/** @typedef {{name:string,label?:string,disabledReason?:string,efforts?:string[],context?:number}} Choice */
/** @typedef {{provider?:string,models:Choice[],efforts:string[],preferredModels?:string[]}} Catalogue */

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
 * @returns {{name:string,levels:string[],index:number}} Visible choices
 */
export const display = (list, value, level) => {
  const selected = list?.models.find(m => m.name === value);
  const levels = ['', ...(selected?.efforts ?? fallbackLevels(list, value))];
  return {
    levels,
    index: Math.max(0, levels.indexOf(level)),
    name: selected?.label || value || 'Provider default',
  };
};

/**
 * @param {{open:boolean,catalogue?:Catalogue,provider:string,node:string,refresh:number,value:string,level:string}} state - Picker state
 * @returns {{list?:Catalogue,loading:boolean,levels:string[],index:number,name:string}} Available controls
 */
export const useListing = ({
  open,
  catalogue,
  provider,
  node,
  refresh,
  value,
  level,
}) => {
  const { data, loading } = useResource(
    async () =>
      open ? (catalogue ?? choices(provider, node, refresh > 0)) : undefined,
    [open, provider, node, refresh, catalogue]
  );
  const list = catalogue ? { provider, ...catalogue } : data;
  return { list, loading, ...display(list, value, level) };
};
