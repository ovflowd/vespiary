import { z } from 'zod';

import { modelId } from './fields.mjs';

export const commonEfforts = /** @type {const} */ (['low', 'medium', 'high']);
export const efforts = /** @type {const} */ ([
  ...commonEfforts,
  'xhigh',
  'max',
]);
export const effort = z.enum(efforts).nullish();

/**
 * Return the subset exposed by the CLI and the selected model.
 * @param {string} provider - Adapter id
 * @param {string|null} [model] - Model id or alias
 * @returns {readonly string[]} Available levels
 */
export const effortLevels = (provider, model = null) => {
  if (provider === 'codex') {
    return /^gpt-4/i.test(model ?? '') ? [] : commonEfforts;
  }
  if (
    provider !== 'claude' ||
    /haiku-4|claude-3|sonnet-4-5/i.test(model ?? '')
  ) {
    return [];
  }
  if (/opus-4-5/i.test(model ?? '')) {
    return commonEfforts;
  }
  return /(?:opus|sonnet)-4-6/i.test(model ?? '')
    ? [...commonEfforts, 'max']
    : efforts;
};

/**
 * The effort Claude Code runs a model at when nothing sets one, as its
 * documentation lists it (read 2026-12-23):
 * https://code.claude.com/docs/en/model-config#adjust-effort-level
 * A login, an organization or an environment variable can set another. A model
 * that is not named here, an alias included, has no known default.
 */
const claudeDefaults = new Map(
  Object.entries({
    medium: [
      'fable-5-2',
      'haiku-5-5',
      'opus-5-5',
      'opus-5-6',
      'sonnet-5-5',
      'sonnet-5-6',
    ],
    high: [
      'fable-5',
      'fable-5-1',
      'opus-4-6',
      'opus-4-8',
      'opus-5',
      'sonnet-4-6',
      'sonnet-5',
    ],
    xhigh: ['opus-4-7'],
  }).flatMap(([level, models]) =>
    models.map(model => [`claude-${model}`, level])
  )
);

/**
 * @param {string} model - Model id, with or without its date or context size
 * @returns {string|null} Its documented default level, null when unknown
 */
export const claudeDefaultEffort = model =>
  claudeDefaults.get(model.replace(/(?:-\d{8})?(?:\[1m\])?$/u, '')) ?? null;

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
        Array.isArray(value) ===
          ['protectedBranches', 'jobBranchPatterns'].includes(key) &&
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
