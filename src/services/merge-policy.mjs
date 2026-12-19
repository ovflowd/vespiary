import { z } from 'zod';

import { modelId } from '#config/fields.mjs';
import { projectPolicy } from '#config/sections/git-policy.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { invalid } from '#core/errors.mjs';

import { patterns } from './job-branch.mjs';
import { fromJson } from './utils.mjs';

/** @import {Row} from '#store/types.d.ts' */
/** @import {ServiceDeps} from './types.d.ts' */

/**
 * Reject changes through generic project writes, including dropping old bases.
 * @param {Record<string, unknown> | undefined} next - Replacement overrides
 * @param {Record<string, unknown>} current - Existing overrides
 */
export function assertFrozenPolicy(next, current = {}) {
  if (
    next?.gitPolicy !== undefined &&
    !projectPolicy.safeParse(next.gitPolicy).success
  ) {
    throw invalid('Invalid Git policy');
  }
  if (
    next?.protectedBranches !== undefined &&
    !patterns.safeParse(next.protectedBranches).success
  ) {
    throw invalid('Invalid protectedBranches configuration');
  }
  for (const key of ['mergeQueue', 'land']) {
    if (next && JSON.stringify(next[key]) !== JSON.stringify(current[key])) {
      throw invalid('Merge queue settings are disabled');
    }
  }
}

export const overrideSchema = z
  .record(
    z.string(),
    z.union([
      z.array(z.string()),
      modelId,
      z.looseObject({ model: modelId.nullish() }),
      z.null(),
    ])
  )
  .refine(values =>
    Object.entries(values).every(
      ([key, value]) => Array.isArray(value) === (key === 'protectedBranches')
    )
  )
  .optional();
const storedPolicy = z.looseObject({
  gitPolicy: projectPolicy.optional(),
  protectedBranches: patterns.optional(),
  land: landPolicy.optional(),
  mergeQueue: landPolicy.optional(),
});

/** Validate without materializing defaults over inherited settings.
 * @param {Row} row - Stored project
 */
export const validSettings = row => {
  const values = fromJson(row.provider_overrides, null);
  return (
    storedPolicy.safeParse(values).success &&
    overrideSchema.safeParse(values).success
  );
};

/** @param {ServiceDeps} deps - The store */
export const invalidSettings = async ({ store }) => {
  const rows = await store.all(
    'SELECT name, provider_overrides FROM projects ORDER BY name'
  );
  return rows.filter(row => !validSettings(row)).map(row => String(row.name));
};
