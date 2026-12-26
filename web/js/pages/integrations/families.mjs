import { RUNTIME_LABELS } from '../../components/model-catalogue.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, plural } from '../../lib/format.mjs';
import { variantTags } from '../../lib/marketplace.mjs';

/** @import { Listing } from '../../lib/marketplace.mjs' */

/**
 * What a node has and is pulling, by `<runtime>:<name>`.
 *
 * @param {any} entry - The node's answer, if any
 * @returns {{ installed: Set<string>, pulling: Set<string> }} The models
 */
export const modelsOn = entry => ({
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
 * Ask one node again. An unreachable node answers with its error in the entry.
 * @param {string} node - Node id
 * @param {AbortSignal} signal - Cancellation signal
 * @returns {Promise<any>} The node's answer
 */
export const loadNodeModels = async (node, signal) => {
  const query = new URLSearchParams({ node });
  const body = await api.get(`/models?${query}`, { signal });
  const [entry] = body.nodes;
  if (entry.error) {
    throw new Error(entry.error);
  }
  return entry;
};

const compact = new Intl.NumberFormat('en', { notation: 'compact' });

/**
 * Project a family onto the target node while counting installs across nodes.
 * @param {any} model - Catalogue family
 * @param {any[]} nodes - Inventory
 * @param {any} node - Selected node
 * @returns {Listing} Searchable entry
 */
export const modelListing = (model, nodes, node) => {
  const installed = node
    ? modelsOn(node).installed
    : new Set(nodes.flatMap(entry => [...modelsOn(entry).installed]));
  const sizes = model.variants.map((/** @type {any} */ variant) => ({
    id: variant.id,
    tags: variantTags(model.tags, variant),
    sizeBytes: variant.sizeBytes,
    installed: installed.has(`${model.runtime}:${variant.id}`),
    fits: variant.fits.some(
      (/** @type {any} */ fit) =>
        (!node || fit.nodeId === node.node.id) &&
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
    mark: 'listed',
    category: model.runtime,
    icon: model.runtime,
    // The generated ones only repeat the name and the runtime's tag.
    description: /^(.+) for (?:Ollama|MLX)\.$/.test(model.description ?? '')
      ? ''
      : (model.description ?? ''),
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
export const familyNodes = (model, nodes) => {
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
