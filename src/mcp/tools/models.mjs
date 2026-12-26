import { z } from 'zod';

import { CATALOGUE_TAGS } from '#providers/local/constants.mjs';
import { clusterCatalogue } from '#providers/local/model-routes.mjs';

import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */
/** @import { CatalogueModel } from '#providers/local/types.d.ts' */

/**
 * One line per size of a catalogue model, with the nodes it fits on the GPU.
 *
 * @param {CatalogueModel} model - The entry
 * @returns {string[]} The lines
 */
const lines = model =>
  model.variants.map(variant => {
    const gpu = (variant.fits ?? [])
      .filter(fit => fit.level === 'gpu')
      .map(fit => fit.node);

    return (
      `- ${model.runtime}:${variant.id} (${model.family}; ${model.tags.join(', ') || 'no tags'}): ` +
      `${Math.round(variant.sizeBytes / 1e8) / 10} GB, ${gpu.length > 0 ? `fits the GPU of ${gpu.join(', ')}` : 'fits no GPU'}`
    );
  });

const searchModelsInput = z.strictObject({
  q: z
    .string()
    .max(200)
    .optional()
    .describe('words to match, such as coder or qwen3'),
  runtime: z.enum(['ollama', 'mlx']).optional().describe('only this runtime'),
  tag: z.enum(CATALOGUE_TAGS).optional().describe('only this capability'),
});

export const modelTools = [
  defineTool({
    name: 'search_models',
    title: 'Local model catalogue',
    description:
      'Popular Ollama and MLX models to run on the nodes, each size with its download and the nodes whose GPU it fits. ' +
      'Read-only: an admin pulls a model (vespiary models pull) before a job can use it as ollama:<model> or mlx:<repo>.',
    access: 'read',
    input: searchModelsInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `search_models`.
     *
     * @param {z.output<typeof searchModelsInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const catalogue = await clusterCatalogue(call.ctx, args);

      return result(
        catalogue.models.flatMap(lines).join('\n') || 'No model matches.',
        catalogue
      );
    },
  }),
];
