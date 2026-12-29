import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import {
  CATALOGUE_TAGS,
  MEMORY_OVERHEAD,
  UNIFIED_GPU_SHARE,
} from './constants.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/**
 * @import {
 *   CatalogueModel,
 *   CatalogueQuery,
 *   ModelFit,
 *   NodeHardware,
 * } from './types.d.ts'
 */

const CATALOGUE_FILE = join(import.meta.dirname, 'catalogue.json');

const variantSchema = z.strictObject({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(100),
  sizeBytes: z.number().int().min(0),
  context: z.string().max(20).nullable(),
  default: z.literal(true).optional(),
});

const catalogueSchema = z.strictObject({
  refreshedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  models: z.array(
    z.strictObject({
      runtime: z.enum(['ollama', 'mlx']),
      name: z.string().min(1).max(100),
      family: z.string().min(1).max(100),
      sourceUrl: z.url({ protocol: /^https$/ }),
      updatedAt: z.iso.date(),
      downloads: z.number().int().nonnegative(),
      description: z.string().max(1000).nullable(),
      license: z.string().max(100).nullable(),
      tags: z.array(z.enum(CATALOGUE_TAGS)),
      variants: z.array(variantSchema).min(1),
    })
  ),
});

/** @type {Promise<z.output<typeof catalogueSchema>> | null} */
let loaded = null;

/**
 * Reads the vendored catalogue once and checks it, so a bad refresh fails
 * the tests instead of the dashboard.
 *
 * @returns {Promise<z.output<typeof catalogueSchema>>} The catalogue
 */
const loadCatalogue = async () => {
  const text = await readFile(CATALOGUE_FILE, 'utf8');

  return catalogueSchema.parse(JSON.parse(text));
};

/**
 * The vendored catalogue of models to install, read on first use.
 *
 * @returns {Promise<z.output<typeof catalogueSchema>>} The catalogue
 */
export const readCatalogue = () => {
  loaded ??= loadCatalogue();

  return loaded;
};

/**
 * Match only exact installed tags. A custom tag can point anywhere.
 * @returns {Promise<Map<string,string|null>>} Published context by runtime and id
 */
export const installedContexts = async () => {
  const { models } = await readCatalogue();
  return new Map(
    models.flatMap(model =>
      model.variants.map(
        variant =>
          /** @type {const} */ ([
            `${model.runtime}/${variant.id}`,
            variant.context,
          ])
      )
    )
  );
};

/**
 * Roughly the memory a model takes to run at its default context: its
 * weights plus a share for the context and the runtime.
 *
 * @param {number} sizeBytes - Its download size
 * @returns {number} Bytes
 */
export const requiredBytes = sizeBytes =>
  Math.ceil(sizeBytes * MEMORY_OVERHEAD);

/**
 * Bytes as whole gigabytes, the way GPUs are sold.
 *
 * @param {number} bytes - Bytes
 * @returns {string} `16 GB`
 */
const gigabytes = bytes => `${Math.max(1, Math.round(bytes / 2 ** 30))} GB`;

/**
 * How much memory the node's GPU can use for a model: Apple silicon shares
 * its RAM (macOS lets the GPU wire about two thirds of it, three quarters
 * above 36 GB), a discrete GPU has its own, and several GPUs split a model.
 *
 * @param {NodeHardware} hardware - What the node reported
 * @returns {{ bytes: number, label: string } | null} The GPU memory, or null
 * without a GPU
 */
const gpuMemory = hardware => {
  if (hardware.unified && hardware.ramBytes) {
    const share = hardware.ramBytes > 36 * 2 ** 30 ? 0.75 : UNIFIED_GPU_SHARE;

    return {
      bytes: Math.floor(hardware.ramBytes * share),
      label: `${gigabytes(hardware.ramBytes)} unified memory`,
    };
  }

  const bytes = hardware.gpus.reduce((sum, gpu) => sum + gpu.vramBytes, 0);

  if (bytes === 0) {
    return null;
  }

  return {
    bytes,
    label:
      hardware.gpus.length === 1
        ? `${gigabytes(bytes)} GPU`
        : `${hardware.gpus.length} GPUs (${gigabytes(bytes)})`,
  };
};

/**
 * Whether a model fits a node: on its GPU, partly on its CPU (Ollama splits
 * the layers, slowly), on its CPU only, or not at all.
 *
 * @param {number} needed - The memory the model needs
 * @param {{ name: string, hardware: NodeHardware | null }} node - The node
 * and what it reported
 * @returns {Omit<ModelFit, 'nodeId'>} The fit and a line saying it
 */
export const fitOn = (needed, { name, hardware }) => {
  if (!hardware?.ramBytes) {
    return { node: name, level: 'unknown', text: `${name} reports no memory` };
  }

  const gpu = gpuMemory(hardware);

  if (gpu && needed <= gpu.bytes) {
    return { node: name, level: 'gpu', text: `fits ${name}'s ${gpu.label}` };
  }

  if (gpu && !hardware.unified && needed <= gpu.bytes + hardware.ramBytes / 2) {
    return {
      node: name,
      level: 'partial',
      text: `partly on ${name}'s CPU: more than its ${gpu.label}`,
    };
  }

  if (!gpu && !hardware.unified && needed <= hardware.ramBytes / 2) {
    return {
      node: name,
      level: 'cpu',
      text: `CPU only on ${name}, slow: no GPU`,
    };
  }

  return {
    node: name,
    level: 'none',
    text: `too big for ${name} (${gigabytes(needed)} needed)`,
  };
};

/**
 * Whether an entry matches a search: every word in its name, family,
 * description, tags or a variant's id.
 *
 * @param {CatalogueModel} model - The entry
 * @param {string[]} words - The search, lowercased
 * @returns {boolean} True when it matches
 */
const matches = (model, words) => {
  const haystack = [
    model.name,
    model.family,
    model.description ?? '',
    ...model.tags,
    ...model.variants.map(variant => variant.id),
  ]
    .join(' ')
    .toLowerCase();

  return words.every(word => haystack.includes(word));
};

/**
 * The catalogue entries a query asks for, each variant with the memory it
 * needs and how it fits each node given. MLX models fit only the nodes that
 * can run MLX.
 *
 * @param {CatalogueQuery} query - The search, runtime, tag and nodes
 * @returns {Promise<{ refreshedAt: string, models: CatalogueModel[] }>} The
 * entries
 */
export const searchCatalogue = async query => {
  const catalogue = await readCatalogue();
  const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const nodes = query.nodes ?? [];
  const models = catalogue.models
    .filter(model => !query.runtime || model.runtime === query.runtime)
    .filter(model => !query.tag || model.tags.includes(query.tag))
    .filter(model => matches(model, words))
    .map(model => {
      const platforms = LOCAL_RUNTIMES[model.runtime].platforms;
      const able = nodes.filter(
        node => platforms === null || platforms.includes(node.platformArch)
      );

      return {
        ...model,
        variants: model.variants.map(variant => {
          const needed = requiredBytes(variant.sizeBytes);

          return {
            ...variant,
            requiredBytes: needed,
            fits: able.map(node => ({
              nodeId: node.id,
              ...fitOn(needed, node),
            })),
          };
        }),
      };
    });

  return { refreshedAt: catalogue.refreshedAt, models };
};
