import { z } from 'zod';

import { modelId } from './fields.mjs';

const common = /** @type {const} */ (['low', 'medium', 'high']);
const levels = /** @type {const} */ ([...common, 'xhigh', 'max']);
export const effort = z.enum(levels).nullish();

/**
 * Return the subset exposed by the CLI and the selected model.
 * @param {string} provider - Adapter id
 * @param {string|null} [model] - Model id or alias
 * @returns {readonly string[]} Available levels
 */
export const effortLevels = (provider, model = null) => {
  if (provider === 'codex') {
    return /^gpt-4/i.test(model ?? '') ? [] : common;
  }
  if (
    provider !== 'claude' ||
    /haiku-4|claude-3|sonnet-4-5/i.test(model ?? '')
  ) {
    return [];
  }
  if (/opus-4-5/i.test(model ?? '')) {
    return common;
  }
  return /(?:opus|sonnet)-4-6/i.test(model ?? '') ? [...common, 'max'] : levels;
};

/**
 * Check a complete target after merging settings.
 * @param {{provider:string,model?:string|null,effort?:string|null}} target - Selection
 * @returns {boolean} Whether the target supports the requested level
 */
export const validEffort = target =>
  !target.effort ||
  effortLevels(target.provider, target.model).includes(target.effort);

export const providerOverrides = z
  .record(
    z.string(),
    z.union([
      z.array(z.string()),
      modelId,
      z.looseObject({ model: modelId.nullish(), effort }),
      z.null(),
    ])
  )
  .refine(values =>
    Object.entries(values).every(
      ([key, value]) =>
        Array.isArray(value) === (key === 'protectedBranches') &&
        (!value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          validEffort({
            provider: key,
            model: value.model,
            effort: value.effort,
          }))
    )
  )
  .optional();
