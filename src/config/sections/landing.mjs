import { z } from 'zod';

const minApprovals = z.int().min(1).max(5);
const countOwnApprovals = z.boolean();
const orchestratorApproves = z.boolean();

/** How many people approve a landing, and whether the orchestrator may where
 * that is one. A missing value is the one of an upgraded installation; a new
 * one stores its own at the first start. */
export const landingSchema = z
  .strictObject({
    minApprovals: minApprovals.default(1),
    countOwnApprovals: countOwnApprovals.default(false),
    orchestratorApproves: orchestratorApproves.default(false),
  })
  .prefault({});

/** The stored row, which may hold settings of a later release. */
export const storedLanding = z
  .object(landingSchema.unwrap().shape)
  .prefault({});

/** What a project sets differently. A default here would override the
 * settings, so no key has one. */
export const projectRules = z.strictObject({
  minApprovals: minApprovals.optional(),
  countOwnApprovals: countOwnApprovals.optional(),
});
