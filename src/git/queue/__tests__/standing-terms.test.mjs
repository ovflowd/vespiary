import assert from 'node:assert/strict';
import { it } from 'node:test';

import { swarmSchema } from '#config/sections/agents.mjs';
import { landPolicy } from '#config/sections/merge-queue.mjs';
import { reviewPolicy } from '#services/review/policy.mjs';

import { turnedDownBy } from '../approvals.mjs';
import { reviewKey } from '../declined.mjs';
import { laneFor } from '../policy.mjs';
import { grantReview } from '../standing-grant.mjs';

/** @import { Project } from '#services/types.d.ts' */

/** @typedef {Record<string,unknown>} Values */
/** @typedef {{queue?:Values,swarm?:Values,review?:Values,overrides?:Values}} Setup */

/** The sections of the settings that a digest was computed from. */
const sectionsRead = new Set();

const own = [{ paths: ['out.txt'], command: ['make'] }];
const standing = { approvalMode: 'standing' };
const instanceModels = { mergeQueue: { repair: { models: ['codex'] } } };

/** The digest of a queue whose project and instance have these settings.
 * @param {Setup} setup - Queue settings of the project, the instance's swarm section, the project's review settings and its other overrides
 * @returns {Promise<string>} Its terms */
async function termsOf({ queue = {}, swarm = {}, review, overrides }) {
  const project = {
    id: 'p_stored',
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/o/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      ...overrides,
      mergeQueue: { enabled: true, ...queue },
      ...(review && { review }),
    },
  };
  const values = /** @type {Record<string,unknown>} */ ({
    mergeQueue: landPolicy.parse({}),
    swarm: swarmSchema.parse(swarm),
  });
  const settings = {
    get: async (/** @type {string} */ name) => {
      sectionsRead.add(name);
      return values[name];
    },
  };
  const { terms } = await laneFor(
    /** @type {Parameters<typeof laneFor>[0]} */ (
      /** @type {unknown} */ ({ services: { settings } })
    ),
    /** @type {Project} */ (/** @type {unknown} */ (project))
  );
  return terms;
}

const asShipped =
  '937b65c0d621e516527f1b9a5bbbe9240c8ebed6bd08f5f167b1bd1a9003cbbc';
const autolandOff =
  '250fb407e243ef43e242c87c45dc370f61bcf7518ce02cae28dfec02d28afd08';
const ownModels =
  '0749f408ab546e73ad35dfc967b0e040dfdedacef9a4210e062601390cc68050';
const perEntry =
  'c8041e9f73e4fd032a07b6e3f7fb6061f5efb196935ffcb5a04eaadaf0999030';

/** Terms as 0.3.0-rc.7 itself computed them for this project, per settings.
 * @type {[string,Setup,string][]} */
const stored = [
  ['per entry, as shipped', {}, perEntry],
  [
    'per entry, repairs loosened',
    {
      queue: {
        gateRepairAttempts: 5,
        requireLightweightReview: false,
        conflicts: false,
        maxRepairAttempts: 0,
      },
    },
    perEntry,
  ],
  ['standing, as shipped', { queue: standing }, asShipped],
  [
    'standing, 100 hours and checks',
    { queue: { ...standing, approvalHours: 100, checks: [['npm', 'test']] } },
    '67ef2af8ab17dca6c5c7eb3e2bfcdc0f99812d00e2a7c2b9cc76f23914ab494d',
  ],
  [
    'standing, autoland after a repair off',
    { queue: { ...standing, autoLandAfterRepair: false } },
    autolandOff,
  ],
  [
    'standing, check repairs',
    { queue: { ...standing, gateRepairAttempts: 5 } },
    '86409f0ae1aac5966ef62fba209b9eb55dde5a85693ac0fc0f5702333d65a692',
  ],
  [
    'standing, own repair models',
    { queue: { ...standing, repairModels: ['claude'] } },
    ownModels,
  ],
  [
    'standing, own generators and no lightweight review',
    {
      queue: {
        ...standing,
        regenerate: own,
        requireLightweightReview: false,
      },
    },
    'a29859e029ce14c20d295b7c71318d5a86ba82851f22628d69b27ca27b99ba31',
  ],
  [
    'standing, autoland after a repair off and conflict repairs off',
    {
      queue: {
        ...standing,
        autoLandAfterRepair: false,
        conflicts: false,
        maxRepairAttempts: 0,
      },
      swarm: instanceModels,
    },
    autolandOff,
  ],
  [
    'standing, own repair models beside those of the instance',
    { queue: { ...standing, repairModels: ['claude'] }, swarm: instanceModels },
    ownModels,
  ],
  [
    'standing, review rounds of the instance',
    {
      queue: standing,
      swarm: {
        review: { maxRounds: 9, softLimit: 2, paused: true, autoExtend: false },
      },
    },
    asShipped,
  ],
  [
    'standing, review settings of the project that queue or fix',
    {
      queue: standing,
      review: {
        autoQueue: false,
        autoFix: false,
        maxRounds: 3,
        fix: { provider: 'codex' },
      },
    },
    asShipped,
  ],
];

for (const [label, setup, terms] of stored) {
  it(`keeps the terms 0.3.0-rc.7 stored for a queue: ${label}`, async () => {
    const now = await termsOf(setup);
    assert.equal(now, terms);
  });
}

/** Per setting of the queue: another value, and whether a standing grant with
 * autoland after a repair on hangs on it. `null` marks one this digest cannot
 * be asked about: the switch of the queue, its branches and a fixed size.
 * @type {Record<string,[unknown,boolean]|null>} */
const queueSettings = {
  enabled: null,
  baseBranches: null,
  speculativeGroupSize: null,
  queueReviewedWork: [true, false],
  approvalMode: ['per-entry', true],
  approvalHours: [2, true],
  requiredChecks: [[], true],
  requireSignature: [false, true],
  checks: [[['npm', 'test']], true],
  checkReaders: [[{ command: ['npm', 'test'], reader: 'node' }], true],
  // The queue runs all of `checks` before anything lands, whatever a job ran.
  jobChecks: [[['npm', 'run', 'test:changed']], false],
  // The job's first fix precedes review and cannot repair a queue entry.
  firstFixModel: ['claude:other', false],
  allowBaselineFailures: [false, true],
  mergeMethod: ['rebase', true],
  preparationConcurrency: [3, false],
  batchSize: [2, false],
  batchWaitSeconds: [5, false],
  waitForRequiredCI: [true, true],
  pauseOnRedBase: [true, true],
  requeueOnMovedBase: [false, false],
  maxRetries: [1, false],
  conflicts: [false, true],
  repairModels: [['claude'], true],
  localRepairModel: ['ollama:qwen3', true],
  maxRepairAttempts: [0, true],
  requireLightweightReview: [false, true],
  gateRepairAttempts: [1, true],
  autoLandAfterRepair: [false, true],
  regenerate: [own, true],
  staleDays: [5, false],
  failedRetentionHours: [1, false],
  historyDays: [5, false],
  queueFixOnFailure: [true, false],
  parkStoppedConflicts: [true, false],
};

/** The same for the review settings of a project. A round limit counts only
 * while a triage may approve by itself.
 * @type {Record<string,[unknown,boolean,boolean?]>} */
const projectReview = {
  convergence: ['strict', true],
  autoShipWhenTriaged: [true, true],
  softLimit: [2, false, true],
  enabled: [false, true],
  maxRounds: [3, false, true],
  autoExtend: [false, false],
  autoExtendRounds: [1, false],
  maxTotalRounds: [3, false, true],
  autoFix: [false, false],
  autoQueue: [false, false],
  reviewer: [{ provider: 'claude' }, true],
  fix: [{ provider: 'claude' }, false],
  template: ['Look at the migrations first.', true],
  triage: ['A typo is a blocker.', true],
  checks: ['npm test', true],
};

/** And for those of the instance.
 * @type {Record<string,[unknown,boolean,boolean?]>} */
const instanceReview = {
  enabled: [false, true],
  provider: ['claude', true],
  account: ['a_1', false],
  accountFailover: [true, false],
  paused: [true, false],
  maxRounds: [3, false, true],
  autoExtend: [false, false],
  autoExtendRounds: [1, false],
  maxTotalRounds: [9, false],
  convergence: ['strict', true],
  autoShipWhenTriaged: [true, true],
  autoCleanUp: [true, false],
  softLimit: [2, false, true],
};

/** And for the settings of the swarm beside its `review` and `mergeQueue`
 * sections: the provider reviews where neither the project nor the review
 * settings name one. The others choose a model, an account or a fallback and
 * stay outside.
 * @type {Record<string,[unknown,boolean]|null>} */
const swarmSettings = {
  mergeQueue: null,
  review: null,
  memory: [{ maxTotal: '50%' }, false],
  spawn: [{ maxDepth: 1 }, false],
  memoryTokens: [100, false],
  memoryEmbeddingModel: [null, false],
  memorySuggestionModels: [{ claude: 'some-model' }, false],
  provider: ['claude', true],
  account: ['a_1', false],
  accountFailover: [true, false],
  effort: ['high', false],
  nodeModels: [[{ nodeId: 'n_1', provider: 'claude' }], false],
  fallbackEfforts: [{ claude: 'high' }, false],
  model: ['some-model', false],
  fallbacks: [['claude'], false],
  maxConcurrentJobs: [1, false],
  maxAttempts: [1, false],
  defaultMode: ['ro', false],
  jobTimeoutMin: [5, false],
  stallTimeoutMin: [5, false],
  parkedRetryHours: [0, false],
};

it('has a decision for every setting of the queue and of the reviews', () => {
  const review = swarmSchema.parse({}).review;
  assert.deepEqual(
    Object.keys(swarmSettings).toSorted(),
    Object.keys(swarmSchema.unwrap().shape).toSorted()
  );
  assert.deepEqual(
    Object.keys(queueSettings).toSorted(),
    Object.keys(landPolicy.shape).toSorted()
  );
  assert.deepEqual(
    Object.keys(projectReview).toSorted(),
    Object.keys(reviewPolicy.shape).toSorted()
  );
  assert.deepEqual(
    Object.keys(instanceReview).toSorted(),
    [...Object.keys(review), 'account', 'accountFailover'].toSorted()
  );
});

for (const [name, decision] of Object.entries(queueSettings)) {
  if (!decision) {
    continue;
  }
  const [value, counts] = decision;
  it(`${counts ? 'ends' : 'keeps'} a standing grant when ${name} changes`, async () => {
    const before = await termsOf({ queue: standing });
    const after = await termsOf({ queue: { ...standing, [name]: value } });
    assert.equal(after !== before, counts);
  });
}

for (const [name, decision] of Object.entries(swarmSettings)) {
  if (!decision) {
    continue;
  }
  const [value, counts] = decision;
  it(`${counts ? 'ends' : 'keeps'} a standing grant when the swarm's ${name} changes`, async () => {
    const before = await termsOf({ queue: standing });
    const after = await termsOf({
      queue: standing,
      swarm: { [name]: value },
    });
    assert.equal(after !== before, counts);
  });
}

const reviews = /** @type {const} */ ([
  ['project', projectReview],
  ['instance', instanceReview],
]);
for (const [scope, table] of reviews) {
  /** @param {Values} values - Review settings of that scope
   * @returns {Setup} A standing queue under them */
  const under = values =>
    scope === 'project'
      ? { queue: standing, review: values }
      : { queue: standing, swarm: { review: values } };
  for (const [name, [value, counts, withAutoShip]] of Object.entries(table)) {
    it(`${counts ? 'ends' : 'keeps'} a standing grant when the review's ${name} of the ${scope} changes`, async () => {
      const before = await termsOf(under({}));
      const after = await termsOf(under({ [name]: value }));
      assert.equal(after !== before, counts);
    });
    if (withAutoShip) {
      it(`ends a standing grant when the review's ${name} of the ${scope} changes while a triage approves by itself`, async () => {
        const autoShip = { autoShipWhenTriaged: true };
        const before = await termsOf(under(autoShip));
        const after = await termsOf(under({ ...autoShip, [name]: value }));
        assert.notEqual(after, before);
      });
    }
  }
}

it("keeps a standing grant when a provider's own settings or the project's own model for a provider change", async () => {
  sectionsRead.clear();
  const before = await termsOf({ queue: standing });
  const after = await termsOf({
    queue: standing,
    overrides: { codex: { model: 'some-model', effort: 'high' }, claude: 'm' },
  });
  assert.equal(after, before);
  // `providers.<id>.command`, `enabled`, `extraArgs`, `env`, `model` and
  // `defaultEffort` and the accounts are in sections the digest never reads.
  assert.deepEqual([...sectionsRead].toSorted(), ['mergeQueue', 'swarm']);
});

it('counts the repair models of the instance only where the project names none', async () => {
  const before = await termsOf({ queue: standing });
  const set = await termsOf({ queue: standing, swarm: instanceModels });
  assert.notEqual(set, before);
  const other = await termsOf({
    queue: standing,
    swarm: { mergeQueue: { repair: { models: ['claude'] } } },
  });
  assert.notEqual(other, set);
  const none = await termsOf({
    queue: standing,
    swarm: { mergeQueue: { repair: { models: [] } } },
  });
  assert.equal(none, before);
});

it('counts the reviewer of the instance only where the project names none', async () => {
  const review = { reviewer: { provider: 'codex' } };
  const before = await termsOf({ queue: standing, review });
  const after = await termsOf({
    queue: standing,
    review,
    swarm: { review: { provider: 'claude' } },
  });
  assert.equal(after, before);
});

it('counts the provider of the swarm only where it is the one that reviews', async () => {
  const swarm = { provider: 'claude' };
  const shipped = await termsOf({ queue: standing });
  const moved = await termsOf({ queue: standing, swarm });
  assert.notEqual(moved, shipped);
  const same = await termsOf({
    queue: standing,
    swarm: { provider: 'codex', review: { provider: 'claude' } },
  });
  const named = { provider: 'claude', review: { provider: 'claude' } };
  const underReview = await termsOf({ queue: standing, swarm: named });
  assert.equal(underReview, same);
  assert.equal(same, moved);
  const review = { reviewer: { provider: 'codex' } };
  const chosen = await termsOf({ queue: standing, review });
  const ownMoved = await termsOf({ queue: standing, review, swarm });
  assert.equal(ownMoved, chosen);
  const explicit = await termsOf({
    queue: standing,
    swarm: { review: { provider: 'codex' } },
  });
  assert.equal(explicit, shipped);
});

it('reads a reviewer of the project without any field as no reviewer', async () => {
  const before = await termsOf({ queue: standing });
  for (const reviewer of [{}, { provider: undefined, model: undefined }]) {
    const after = await termsOf({ queue: standing, review: { reviewer } });
    assert.equal(after, before);
  }
  const model = await termsOf({
    queue: standing,
    review: { reviewer: { model: 'some-model' } },
  });
  assert.notEqual(model, before);
});

it('counts the conflict repairs only while repaired work lands under a grant', async () => {
  const off = { ...standing, autoLandAfterRepair: false };
  const before = await termsOf({ queue: off });
  for (const change of [{ conflicts: false }, { maxRepairAttempts: 12 }]) {
    const after = await termsOf({ queue: { ...off, ...change } });
    assert.equal(after, before, JSON.stringify(change));
  }
  const models = await termsOf({ queue: off, swarm: instanceModels });
  assert.equal(models, before);
});

it('leaves a queue without standing approval as it was, whatever the reviews are', async () => {
  const before = await termsOf({});
  const after = await termsOf({
    queue: { conflicts: false, maxRepairAttempts: 0 },
    swarm: {
      ...instanceModels,
      review: { enabled: false, provider: 'claude' },
    },
    review: { template: 'Another prompt.', convergence: 'strict' },
  });
  assert.equal(after, before);
});

it('reads the neutral values as 0.3.0 ships them', () => {
  const shipped = landPolicy.parse({});
  const review = swarmSchema.parse({}).review;
  assert.deepEqual(
    [shipped.conflicts, shipped.maxRepairAttempts, shipped.repairModels],
    [true, 4, []]
  );
  assert.deepEqual(
    [shipped.requireLightweightReview, shipped.gateRepairAttempts],
    [true, 0]
  );
  assert.deepEqual(
    shipped.regenerate.flatMap(rule => rule.paths),
    [
      'package-lock.json',
      'THIRD_PARTY_NOTICES',
      'docs/api/openapi.json',
      'docs/api.md',
    ]
  );
  assert.deepEqual(
    [review.enabled, review.convergence, review.autoShipWhenTriaged],
    [true, 'converge', false]
  );
  assert.deepEqual(
    [review.maxRounds, review.softLimit, review.provider],
    [7, 4, null]
  );
  assert.equal(swarmSchema.parse({}).provider, 'codex');
});

it('reads an answered request without options as turned down, unless it expired', async () => {
  for (const [state, held] of /** @type {const} */ ([
    ['denied', true],
    ['approved', true],
    ['expired', false],
  ])) {
    const entry = { id: 'j_1', actor: 'pe_owner', candidate: 'abc' };
    const request = {
      jobId: 'j_1',
      state,
      detail: { landing: { base: 'main' } },
      deciderPersonId: 'pe_owner',
      decidedAt: 1,
    };
    const ctx = {
      services: { approvals: { answersTo: async () => [request] } },
    };
    const { all } = await turnedDownBy(
      /** @type {Parameters<typeof turnedDownBy>[0]} */ (
        /** @type {unknown} */ (ctx)
      ),
      /** @type {Parameters<typeof turnedDownBy>[1]} */ (
        /** @type {unknown} */ ({ base: 'main', entries: [entry] })
      ),
      /** @type {Parameters<typeof turnedDownBy>[2]} */ (
        /** @type {unknown} */ (entry)
      )
    );
    assert.equal(all.length > 0, held, state);
  }
});

it('shows coverage for reviews inside the window or explicitly included', async t => {
  const entry = {
    id: 'j_unticked',
    head: 'a'.repeat(40),
    review: 'j_review',
    reviewedAt: 5,
    state: 'waiting',
    priority: 0,
    depends: [],
  };
  const older = { ...entry, reviewedAt: 4 };
  const grant = {
    actor: 'person:owner',
    since: 5,
    until: 100,
  };
  const included = { ...grant, covered: [reviewKey(older)] };
  const empty = { ...grant, excluded: [] };
  const excluded = { ...grant, excluded: [reviewKey(entry)] };
  for (const [name, review, terms, now, expected] of /** @type {const} */ ([
    ['inside the window with omitted exclusions', entry, grant, 10, 'covered'],
    ['inside the window with empty exclusions', entry, empty, 10, 'covered'],
    ['before the window without inclusion', older, grant, 10, 'waiting'],
    ['before the window with inclusion', older, included, 10, 'covered'],
    ['at expiry with inclusion', older, included, 100, 'waiting'],
    [
      'inside the window with a matching exclusion',
      entry,
      excluded,
      10,
      'waiting',
    ],
  ])) {
    await t.test(name, () => {
      assert.equal(grantReview(review, terms, now, 'standing'), expected);
    });
  }
});
