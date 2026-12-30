import assert from 'node:assert/strict';

import {
  changes,
  finding,
  finish,
  head,
  report,
  setup,
} from '#test/review.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import { Job } from '../types.d.ts' */

/** @param {TestServices} t - Replay store
 * @param {number} index - Zero-based round
 * @param {number} count - Observed blockers
 * @param {{kind:Finding['class'],detail?:string}} options - Fixture classification and evidence */
async function replayRound(t, index, count, { kind, detail }) {
  const { reviews, queue } = t.services;
  const [work] = await queue.list();
  if (index === 2) {
    assert.match(work.prompt, /CLASS SWEEP/);
    assert.match(work.prompt, /site_0_0/);
    assert.match(work.prompt, /site_1_0/);
  }
  if (index > 0) {
    const row = await t.services.jobs.get(work.autopilot?.root ?? '');
    const last = row.autopilot?.history?.at(-1);
    const outcomes =
      last?.blockers.map((_, n) => `B${n + 1} fixed: regressions.test.mjs`) ??
      [];
    const sites =
      last?.sweep?.map(
        item => `Sweep site: ${item.location.file}#${item.location.symbol}`
      ) ?? [];
    await finish(t, [...outcomes, ...sites].join('\n'), {
      commit: (index + 10).toString(16).repeat(40),
    });
    await reviews.tick();
  }
  const commit = index === 0 ? head : (index + 10).toString(16).repeat(40);
  const issues = Array.from({ length: count }, (_, n) =>
    finding({
      class: kind,
      ...(detail && { reproduction: detail, suggestion: detail }),
      location: {
        file: 'src/feature.mjs',
        symbol: `site_${index}_${n}`,
        component: 'editor',
        line: 12 + n,
      },
    })
  );
  await finish(t, report(commit, issues), { baseCommit: commit });
  await reviews.tick();
}

/** @param {Finding} item - Triaged finding
 * @returns {Pick<Finding, 'id' | 'severity' | 'reachable'> & { ship: boolean, justification: string }} */
const shipAnswer = item => ({
  id: item.id,
  severity: 'low',
  reachable: 'multi-actor race',
  ship: true,
  justification: 'Requires concurrent changes in two tabs.',
});

/** @param {TestServices} t - Review store
 * @param {Record<string, unknown>} [options] - Project review options
 * @param {boolean} [fallback] - Configure an independent target
 * @param {()=>Promise<void>} [beforeDispatch] - Set worker availability before the independent review
 * @returns {Promise<{ root: Job, original:
 * Job, item: Finding }>} */
async function startTriage(t, options = {}, fallback = true, beforeDispatch) {
  const root = await setup(t, {
    convergence: 'converge',
    softLimit: 1,
    autoShipWhenTriaged: true,
    ...options,
  });
  const { reviews, settings } = t.services;
  if (fallback) {
    await settings.update('swarm', { fallbacks: ['claude'] });
  }
  const item = finding();
  await reviews.tick();
  const original = await finish(t, report(head, [item]), {
    baseCommit: head,
    model: 'original',
  });
  await beforeDispatch?.();
  await reviews.tick();
  return { root, original, item };
}

/** @param {TestServices} db - Review store
 * @param {boolean} fallback - Configure an independent target
 * @param {Record<string, unknown>} [options] - Project review options
 * @param {()=>Promise<void>} [beforeDispatch] - Set worker availability before the independent review
 * @returns {Promise<{ root: Job, original:
 * Job }>} */
async function startTieBreak(db, fallback, options, beforeDispatch) {
  const root = await setup(db, options);
  const { reviews, settings } = db.services;
  if (fallback) {
    await settings.update('swarm', { fallbacks: ['claude'] });
  }
  await reviews.tick();
  const original = await finish(db, changes, {
    baseCommit: head,
    model: 'original',
  });
  await reviews.tick();
  await finish(db, 'B1 disputed: the guard rejects the missing input', {
    commit: head,
  });
  await beforeDispatch?.();
  await reviews.tick();
  return { root, original };
}

export { replayRound, shipAnswer, startTieBreak, startTriage };
