import { api } from './api.mjs';
import { loadSection } from './settings.mjs';

/** @typedef {{name:string,label?:string,disabledReason?:string,efforts?:string[],context?:number}} Choice */
/** @typedef {{models:Choice[],efforts:string[],preferredModels?:string[]}} Catalogue */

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
    preferredModels: info.preferredModels,
    efforts: info.efforts ?? [],
    models: [...models.values()],
  };
};
