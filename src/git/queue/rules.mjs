/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/** Store the one switch for approved work that joins the queue by itself.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project as stored
 * @param {boolean} automatic - The choice
 * @param {boolean} [only] - Drop the older review setting too, which could still keep out what autopilot approved */
export async function setAutomatic(ctx, p, automatic, only = false) {
  /** @type {Record<string,any>} */
  const overrides = structuredClone(p.providerOverrides);
  overrides.mergeQueue = {
    ...overrides.mergeQueue,
    queueReviewedWork: automatic,
  };
  if (only) {
    delete overrides.review?.autoQueue;
  }
  await ctx.services.projects.update(
    p.id,
    { providerOverrides: overrides },
    { revision: p.revision }
  );
}
