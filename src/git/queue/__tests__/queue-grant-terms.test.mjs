/** @import { Lane } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { createTestServices } from '#test/services.mjs';

import { grantCovers } from '../grant-cover.mjs';
import { digest, laneFor, policyFor } from '../policy.mjs';
import { readLane } from '../state.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

const { regenerate } = landPolicy.parse({});
const own = [{ paths: ['out.txt'], command: ['make'] }];

/** Per setting: the value that adds nothing to a grant, and two that count. */
const settings = /** @type {const} */ ([
  ['autoLandAfterRepair', false, true],
  ['requireLightweightReview', true, false],
  ['gateRepairAttempts', 0, 2, 3],
  ['repairModels', [], ['claude'], ['codex']],
  ['regenerate', regenerate, own, []],
]);

const neutral = Object.fromEntries(
  settings.map(([name, value]) => [name, value])
);

/** @param {TestServices} t - Scratch services
 * @param {Record<string,unknown>} overrides - Queue settings of the project
 * @returns {Promise<{ ctx: ModuleContext; project: Project; lane: () => Promise<Lane>; grant: () => Promise<void>; granted: () => Promise<boolean>; }>}
 */
async function queue(t, overrides) {
  const { services } = t;
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/o/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true, ...overrides } },
  });
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const lane = async () => {
    const fresh = await services.projects.get(project.id);
    return readLane(ctx, fresh);
  };
  /** Store a standing grant given under the current settings. */
  const grant = async () => {
    const fresh = await services.projects.get(project.id);
    const { key, terms } = await laneFor(ctx, fresh);
    await services.kv.set('merge.queue', key, {
      project: project.id,
      name: project.name,
      base: 'main',
      key,
      terms,
      paused: false,
      entries: [],
      grant: { actor: 'person:p_o', since: 1, until: 9e15 },
    });
  };
  const granted = async () => {
    const read = await lane();
    return Boolean(read.grant);
  };
  return { ctx, project, lane, grant, granted };
}

/** What releases before these settings counted computed for a queue.
 * @param {ModuleContext} ctx - Settings
 * @param {Project} p - Project
 * @returns {Promise<string>}
 */
async function earlierTerms(ctx, p) {
  const policy = await policyFor(ctx, p);
  return digest(
    JSON.stringify([
      'pinned-v1',
      p.id,
      p.source,
      'main',
      policy.requireSignature,
      policy.checks,
      policy.mergeMethod,
      policy.allowBaselineFailures,
      policy.waitForRequiredCI,
      policy.pauseOnRedBase,
      policy.approvalMode,
      policy.approvalHours,
    ])
  );
}

for (const scope of ['project', 'global']) {
  for (const [name, off, ...on] of settings) {
    it(`ends a standing grant when the ${scope} ${name} changes`, async () => {
      await using t = await createTestServices();
      const { projects, settings: stored } = t.services;
      const base = /** @type {Record<string,unknown>} */ ({
        approvalMode: 'standing',
        ...neutral,
      });
      if (scope === 'global') {
        delete base[name];
      }
      const { project, grant, granted } = await queue(t, base);
      /** @param {unknown} value - New value of the setting */
      const change = async value => {
        if (scope === 'global') {
          await stored.update('mergeQueue', { [name]: value });
          return;
        }
        await projects.update(project.id, {
          providerOverrides: {
            mergeQueue: { enabled: true, ...base, [name]: value },
          },
        });
      };
      await change(off);
      let from = /** @type {unknown} */ (off);
      for (const value of /** @type {unknown[]} */ ([...on, off, on[0], off])) {
        await grant();
        const kept = await granted();
        assert.equal(kept, true, `kept with ${JSON.stringify(from)}`);
        await change(value);
        const after = await granted();
        const step = `${JSON.stringify(from)} to ${JSON.stringify(value)}`;
        assert.equal(after, false, step);
        from = value;
      }
    });
  }
}

it('keeps the terms of earlier releases when no such setting counts', async () => {
  await using t = await createTestServices();
  const q = await queue(t, { approvalMode: 'standing', ...neutral });
  const now = await laneFor(q.ctx, q.project);
  const earlier = await earlierTerms(q.ctx, q.project);
  assert.equal(now.terms, earlier);
});

it('ends a grant from before the update once, while a setting counts', async () => {
  await using t = await createTestServices();
  // Autoland after a repair is on unless somebody turns it off.
  const q = await queue(t, { approvalMode: 'standing' });
  await q.grant();
  const { key } = await laneFor(q.ctx, q.project);
  const stored = await t.services.kv.get('merge.queue', key);
  const terms = await earlierTerms(q.ctx, q.project);
  await t.services.kv.set('merge.queue', key, { ...stored, terms });
  const ended = await q.granted();
  assert.equal(ended, false);
  await q.grant();
  const again = await q.granted();
  assert.equal(again, true);
});

it('leaves a queue without standing approval as it was', async () => {
  await using t = await createTestServices();
  const q = await queue(t, {});
  const before = await laneFor(q.ctx, q.project);
  const earlier = await earlierTerms(q.ctx, q.project);
  assert.equal(before.terms, earlier);
  await t.services.projects.update(q.project.id, {
    providerOverrides: {
      mergeQueue: {
        enabled: true,
        gateRepairAttempts: 5,
        requireLightweightReview: false,
        repairModels: ['claude'],
        regenerate: own,
      },
    },
  });
  const changed = await t.services.projects.get(q.project.id);
  const after = await laneFor(q.ctx, changed);
  assert.equal(after.terms, before.terms);
});

it('names no grant owner for repaired work once its settings loosen', async () => {
  await using t = await createTestServices();
  const q = await queue(t, { approvalMode: 'standing', ...neutral });
  await q.grant();
  const { key } = await laneFor(q.ctx, q.project);
  const stored = await t.services.kv.get('merge.queue', key);
  const repaired = {
    id: 'j_repaired',
    head: 'a'.repeat(40),
    state: 'needs decision',
    reviewedAt: 2,
    priority: 0,
    depends: [],
    review: 'j_review',
    author: 'token:ci',
    people: [],
    base: 'c'.repeat(40),
    candidate: 'b'.repeat(40),
    repair: { report: { equivalent: false }, approved: 'b'.repeat(40) },
  };
  await t.services.kv.set('merge.queue', key, {
    ...stored,
    entries: [repaired],
  });
  /** @returns {Promise<string|undefined>} Who the entry lands as */
  const who = async () => {
    const p = await t.services.projects.get(q.project.id);
    const lane = await q.lane();
    const policy = await policyFor(q.ctx, p);
    return grantCovers(lane, lane.entries[0], 3, policy);
  };
  const before = await who();
  assert.equal(before, undefined);
  await t.services.projects.update(q.project.id, {
    providerOverrides: {
      mergeQueue: {
        enabled: true,
        approvalMode: 'standing',
        ...neutral,
        autoLandAfterRepair: true,
      },
    },
  });
  const loosened = await who();
  assert.equal(loosened, undefined);
});

/** Changes that count for a grant since repaired and reviewed work is bound to
 * it: who repairs a conflict, and what makes work reviewed.
 * @type {[string,(t:TestServices,id:string)=>Promise<unknown>][]} */
const changes = [
  [
    'the project turns conflict repairs off',
    ({ services }, id) =>
      services.projects.update(id, {
        providerOverrides: {
          mergeQueue: {
            enabled: true,
            approvalMode: 'standing',
            conflicts: false,
          },
        },
      }),
  ],
  [
    'the instance allows more repair attempts',
    ({ services }) =>
      services.settings.update('mergeQueue', { maxRepairAttempts: 12 }),
  ],
  [
    'the instance names the models that repair',
    ({ services }) =>
      services.settings.update('swarm', {
        mergeQueue: { repair: { models: ['codex'] } },
      }),
  ],
  [
    'the project turns its review off',
    ({ services }, id) =>
      services.projects.update(id, {
        providerOverrides: {
          mergeQueue: { enabled: true, approvalMode: 'standing' },
          review: { enabled: false },
        },
      }),
  ],
  [
    'the instance lets a triage approve by itself',
    ({ services }) =>
      services.settings.update('swarm', {
        review: { autoShipWhenTriaged: true },
      }),
  ],
];

for (const [label, change] of changes) {
  it(`ends a standing grant when ${label}`, async () => {
    await using t = await createTestServices();
    const { project, grant, granted } = await queue(t, {
      approvalMode: 'standing',
    });
    await grant();
    const kept = await granted();
    assert.equal(kept, true);
    await change(t, project.id);
    const after = await granted();
    assert.equal(after, false);
    await grant();
    const again = await granted();
    assert.equal(again, true);
  });
}
