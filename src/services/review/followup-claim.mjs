// What must hold of follow-ups before one job claims them.

import { conflict } from '#core/errors.mjs';
import { withoutMarks } from '#core/text.mjs';

import { otherReleaseNode } from '../ci-repair-limits.mjs';
import { testKind } from './followup-learned.mjs';
import { quotable } from './followup-rules.mjs';

/** @import { ServiceDeps } from '../types.d.ts' */
/** @import { Followup } from './followups.mjs' */

/** A member of another release may lead and would land a repair of tests
 * without asking, whoever queued it.
 * @param {ServiceDeps} deps - Services
 * @param {Followup[]} items - Follow-ups for one job */
async function assertTestsMayRun(deps, items) {
  if (!items.some(testKind)) {
    return;
  }
  const node = await otherReleaseNode(deps);
  if (node) {
    throw conflict(
      `Repairs of tests wait: ${withoutMarks(node.name)} runs Vespiary ${node.version}. Update it, or remove it if it is gone for good`
    );
  }
}

/** Without its marker a job would show a person's notes to the whole project.
 * @param {ServiceDeps} deps - Services
 * @param {Followup[]} items - Follow-ups for one job */
export async function assertClaimable(deps, items) {
  await assertTestsMayRun(deps, items);
  for (const item of items) {
    const row = await deps.store.get(
      `SELECT 1 FROM review_followups f WHERE f.id=? AND ${quotable}`,
      [item.id]
    );
    if (!row) {
      throw conflict(
        'This private follow-up quotes work that was deleted, so Vespiary cannot tell whose notes it holds. Fix it yourself or dismiss it.'
      );
    }
  }
}
