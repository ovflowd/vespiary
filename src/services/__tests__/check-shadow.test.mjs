/** @import {CheckRun} from '#executor/check-report.mjs' */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { it } from 'node:test';

import { checkNote } from '#executor/check-report.mjs';
import { bindChecks, plan } from '#executor/check-selection.mjs';
import { snapshot } from '#executor/check-snapshot.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { proof } from '../check-shadow.mjs';

const checks = [
  { name: 'lint', command: ['lint'] },
  { name: 'unit', command: ['test'] },
];
const checkReaders = [
  { command: checks[1].command, reader: /** @type {const} */ ('node') },
];
const demo = { sourceKind: /** @type {const} */ ('path'), source: '/srv/demo' };
const comparisonChecks = bindChecks(checks, checkReaders, demo);
const rule = {
  kind: 'docs',
  match: ['docs/**'],
  selects: ['lint'],
  why: 'docs only',
  by: 'person:a',
};
const base = 'a'.repeat(40);
const input = {
  checks,
  rules: [rule],
  base,
  target: base,
  paths: ['docs/a'],
  landed: [],
  files: ['docs/a'],
  special: false,
};
it('keeps legacy checkSelection overrides editable after upgrade', async () => {
  await using t = await createTestServices();
  const { projects } = t.services;
  const legacy = [{ enabled: false }, 'custom', null, { checks: [] }];
  for (const [i, checkSelection] of legacy.entries()) {
    const { id } = await createProject(t.services, `legacy-${i}`);
    const providerOverrides = { codex: 'project-model', checkSelection };
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      JSON.stringify(providerOverrides),
      id,
    ]);
    const invalid = await projects.invalidSettings();
    assert.deepEqual(invalid, []);
    const current = await projects.get(id);
    assert.deepEqual(current.providerOverrides, { codex: 'project-model' });
    await assert.rejects(
      projects.create({
        name: `new-${i}`,
        sourceKind: 'path',
        source: `/srv/new-${i}`,
        providerOverrides,
      }),
      /Invalid project policy/
    );
    await assert.rejects(
      projects.update(id, { providerOverrides }),
      /Invalid project policy/
    );
    await projects.update(id, { providerOverrides: current.providerOverrides });
    const exported = await projects.list({ includeLegacyCi: true });
    assert.deepEqual(
      exported.find(p => p.id === id)?.providerOverrides,
      providerOverrides
    );
    const repaired = await projects.update(id, {
      providerOverrides: {
        ...current.providerOverrides,
        checkSelection: { checks },
      },
    });
    assert.deepEqual(repaired.providerOverrides.checkSelection, { checks });
    const cleared = await projects.update(id, {
      providerOverrides: current.providerOverrides,
    });
    assert.deepEqual(cleared.providerOverrides, current.providerOverrides);
  }
});
it('sizes proof with a nonzero floor and more for guards and earlier misses', () => {
  const small = proof(1, 0, 0, false);
  assert.ok(small.probes > 0 && small.jobs > 0 && small.failures > 0);
  assert.ok(proof(1000, 20, 2, true).jobs > small.jobs);
});
it('records missed checks once, demotes the digest and blocks trust without probes', async () => {
  await using t = await createTestServices();
  const { projects, queue, kv } = t.services;
  const project = await createProject(t.services);
  const overrides = {
    checkSelection: { checks },
    mergeQueue: { checks: checks.map(c => c.command), checkReaders },
  };
  await projects.update(project.id, { providerOverrides: overrides });
  const shadow = await plan({ ...input, checks: comparisonChecks });
  const { digest } = shadow.rules[0];
  await kv.set('check.rules', project.id, {
    [digest]: {
      status: 'trusted',
      jobs: 20,
      failures: 5,
      probes: 12,
      misses: [],
    },
  });
  const test = {
    id: 'b'.repeat(64),
    name: 'one',
    file: 'a.test.mjs',
    message: 'c'.repeat(64),
  };
  const run = {
    index: 1,
    base,
    command: 'test',
    commandId: hash('sha256', '["test"]'),
    code: 1,
    reason: 'exit',
    durationMs: 12,
    tests: [{ ...test, status: 'failed' }],
  };
  const checkRuns = /** @type {CheckRun[]} */ ([
    {
      ...run,
      gateRound: 1,
      index: 0,
      commandId: hash('sha256', '["lint"]'),
      code: 0,
      tests: undefined,
    },
    {
      ...run,
      code: 0,
      state: 'target',
      tests: [{ ...test, status: 'passed' }],
    },
    { ...run, gateRound: 1, state: 'retry' },
    { ...run, gateRound: 1, state: 'blocked' },
  ]);
  for (let i = 0; i < 2; i++) {
    await queue.enqueue(
      { project: project.name, title: 'docs', prompt: 'edit' },
      { by: 'a' }
    );
    const job = await queue.lease({ nodeId: 'n' });
    assert.ok(job);
    const done = await queue.fail(job.id, job.leaseToken, {
      error: 'gate',
      retryable: false,
      checkRuns,
      shadow,
    });
    assert.equal(done.metadata.checkShadow.misses[0].check, 'unit');
    assert.equal(done.metadata.checkShadow.savedMs, 24);
    assert.equal(done.metadata.checkShadow.mode, i === 0 ? 'selected' : 'full');
    assert.match(
      checkNote(done.metadata.checkRuns, done.metadata.checkShadow),
      /unit/
    );
  }
  const [view] = await projects.checkRules(project.id);
  assert.equal(view.status, 'draft');
  assert.equal(view.misses.length, 2);
  assert.ok(view.missing.probes > 0);
  const alerts = await t.store.all("SELECT * FROM events WHERE type='alert'");
  assert.equal(
    alerts.filter(a => JSON.stringify(a).includes('check.miss')).length,
    1
  );
  await assert.rejects(
    projects.decideCheck(
      project.id,
      { digest, action: 'trust' },
      async () => {}
    ),
    /proof/i
  );
  await projects.decideCheck(
    project.id,
    { digest, action: 'retire' },
    async () => {}
  );
  const [retired] = await projects.checkRules(project.id);
  assert.equal(retired.status, 'retired');
});

it('records the full queue comparison against a separate target and ignores a recovered retry', async () => {
  await using t = await createTestServices();
  const { projects, queue } = t.services;
  const project = await createProject(t.services);
  await projects.update(project.id, {
    providerOverrides: {
      checkSelection: { checks },
      mergeQueue: { checks: checks.map(c => c.command), checkReaders },
    },
  });
  const shadow = await plan({ ...input, checks: comparisonChecks });
  const test = {
    id: 'a'.repeat(64),
    name: 'case',
    file: 'x.test.mjs',
    status: 'passed',
  };
  const target = {
    index: 1,
    command: 'test',
    commandId: hash('sha256', '["test"]'),
    code: 0,
    reason: 'exit',
    durationMs: 12,
    state: 'target',
    tests: [test],
  };
  const run = {
    ...target,
    code: 1,
    base,
    state: 'retry',
    tests: [{ ...test, status: 'failed' }],
  };
  for (const flaky of [true, false]) {
    await queue.enqueue(
      {
        project: project.name,
        title: 'candidate',
        prompt: 'check',
        mode: 'ro',
        metadata: { comparison: { targetRuns: [target], checkBase: base } },
      },
      { by: 'merge-queue' }
    );
    const job = await queue.lease({ nodeId: 'n' });
    assert.ok(job);
    const done = await queue.complete(job.id, job.leaseToken, {
      shadow,
      metadata: {
        checkRuns: [
          { ...lint, base, gateRound: undefined },
          run,
          flaky
            ? { ...target, base, state: 'flaky' }
            : { ...run, state: 'blocked' },
        ],
      },
    });
    assert.equal(done.metadata.checkShadow.misses.length, flaky ? 0 : 1);
    assert.equal(done.metadata.checkShadow.complete, true);
  }
  const [view] = await projects.checkRules(project.id);
  assert.equal(view.jobs, 2);
  assert.equal(view.failures, 1);
});

/** @import {Shadow,Inputs} from '#executor/check-selection.mjs' */
/** @import {Services} from '../types.d.ts' */

const casePassed = {
  id: 'a'.repeat(64),
  name: 'case',
  file: 'src/one.test.mjs',
  status: /** @type {const} */ ('passed'),
};
const caseFailed = {
  ...casePassed,
  status: /** @type {const} */ ('failed'),
  message: 'b'.repeat(64),
};

/** @param {number} index - Command position
 * @param {Partial<CheckRun>} [patch] - Attempt measurements
 * @returns {CheckRun} One check */
function measured(index, patch = {}) {
  const command = JSON.stringify(checks[index].command);
  return {
    index,
    command,
    commandId: hash('sha256', command),
    gateRound: 1,
    durationMs: 12,
    code: 0,
    reason: 'exit',
    ...patch,
  };
}

const lint = measured(0);
const target = measured(1, {
  base,
  gateRound: undefined,
  state: 'target',
  tests: [casePassed],
});
const passed = measured(1, { base, state: 'passed', tests: [casePassed] });
const first = measured(1, {
  base,
  state: 'retry',
  tests: [caseFailed],
  code: 1,
});
const blocked = { ...first, state: /** @type {const} */ ('blocked') };

/** @param {Services} services - Disposable store
 * @param {string} project - Project name
 * @param {Shadow} shadow - Candidate snapshot
 * @param {readonly CheckRun[]} checkRuns - Gate measurements
 * @returns {Promise<any>} Recorded diagnostic */
async function submit({ queue }, project, shadow, checkRuns) {
  await queue.enqueue({ project, title: 'work', prompt: 'edit' }, { by: 'a' });
  const job = await queue.lease({ nodeId: 'n' });
  assert.ok(job);
  const done = await queue.complete(job.id, job.leaseToken, {
    shadow,
    metadata: { checkRuns },
  });
  return done.metadata.checkShadow;
}

/** @param {Services} services - Disposable store
 * @param {Inputs['checks']} declarations - Configured commands
 * @param {typeof checkReaders} [bindings] - Effective readers
 * @returns {Promise<string>} Project id */
async function configuredProject(services, declarations, bindings = []) {
  const project = await createProject(services);
  await services.projects.update(project.id, {
    providerOverrides: {
      checkSelection: { checks: declarations },
      mergeQueue: {
        checks: declarations.map(c => c.command),
        checkReaders: bindings,
      },
    },
  });
  return project.id;
}

for (const [directory, selected, missed] of /** @type {const} */ ([
  ['', 'src/one.test.mjs', false],
  ['packages/demo', 'src/one.test.mjs', false],
  ['packages/demo', 'src/two.test.mjs', true],
])) {
  it(`compares a failure in src/one.test.mjs with ${selected} from ${directory || 'the repository root'}`, async () => {
    await using t = await createTestServices();
    const declarations = [checks[0], { ...checks[1], subset: ['{files}'] }];
    const id = await configuredProject(t.services, declarations, checkReaders);
    const prefix = directory ? `${directory}/` : '';
    const file = prefix + selected;
    const shadow = await plan({
      ...input,
      directory,
      paths: [file],
      files: [
        ...new Set([
          file,
          `${prefix}src/one.test.mjs`,
          'packages/sibling/src/three.test.mjs',
        ]),
      ],
      rules: [
        {
          ...rule,
          match: [`${prefix}src/*.test.mjs`],
          selects: ['lint', 'unit'],
          narrow: { files: '{changed}' },
        },
      ],
      checks: bindChecks(declarations, checkReaders, demo),
    });
    const diagnostic = await submit(t.services, id, shadow, [
      lint,
      target,
      first,
      blocked,
    ]);
    assert.deepEqual(diagnostic.inputs.rules[0].files, [file]);
    assert.deepEqual(diagnostic.proposal.selected, [
      { name: 'lint' },
      { name: 'unit', files: [`./${selected}`] },
    ]);
    assert.equal(diagnostic.complete, true);
    assert.equal(diagnostic.misses.length, Number(missed));
    const [current] = await t.services.projects.checkRules(id);
    assert.equal(current.digest, shadow.rules[0].digest);
    assert.equal(current.misses.length, Number(missed));
    assert.equal(shadow.rules[0].omittedTests, directory ? Number(missed) : 1);
  });
}

for (const [scenario, runs, complete, failure] of /** @type {const} */ ([
  [
    'zero-exit blocked without report',
    [target, { ...passed, state: 'blocked', tests: undefined }],
    false,
    false,
  ],
  [
    'pass without target report',
    [{ ...target, tests: undefined }, passed],
    false,
    false,
  ],
  [
    'blocked with incomparable retry',
    [
      target,
      first,
      measured(1, {
        ...blocked,
        tests: [{ ...caseFailed, id: 'c'.repeat(64) }],
      }),
    ],
    false,
    false,
  ],
  [
    'zero-exit blocked with a whole report',
    [target, { ...passed, state: 'blocked' }],
    false,
    false,
  ],
  ['zero-exit blocked without a reader', [target, passed], false, false],
  ['pass without a target run', [passed], false, false],
  ['a command that never ran', [target], false, false],
  ['blocked with confirmed repeat', [target, first, blocked], true, true],
  [
    'flaky with comparable recovery',
    [target, first, { ...passed, state: 'flaky' }],
    true,
    false,
  ],
])) {
  it(`requires conclusive reader evidence for ${scenario}`, async () => {
    await using t = await createTestServices();
    const id = await configuredProject(t.services, checks, checkReaders);
    const shadow = await plan({ ...input, checks: comparisonChecks });
    const other = scenario.endsWith('without a reader')
      ? { ...lint, state: /** @type {const} */ ('blocked') }
      : lint;
    const diagnostic = await submit(t.services, id, shadow, [other, ...runs]);
    assert.equal(diagnostic.complete, complete);
    assert.equal(diagnostic.misses.length, Number(failure));
    const [current] = await t.services.projects.checkRules(id);
    assert.equal(current.jobs, Number(complete));
    assert.equal(current.failures, Number(failure));
  });
}

for (const scenario of [
  'repaired in round 2',
  'failed again in round 2',
  'untagged older worker',
]) {
  it(`measures only the final gate round for ${scenario}`, async () => {
    await using t = await createTestServices();
    const id = await configuredProject(t.services, checks, checkReaders);
    const shadow = await plan({ ...input, checks: comparisonChecks });
    const run =
      scenario === 'repaired in round 2' ? [passed] : [first, blocked];
    const current = [lint, ...run].map(r => ({
      ...r,
      durationMs: 2,
      gateRound: 2,
    }));
    const attempts = [target, lint, first, blocked, ...current];
    const legacy = scenario === 'untagged older worker';
    const diagnostic = await submit(
      t.services,
      id,
      shadow,
      legacy ? attempts.map(r => ({ ...r, gateRound: undefined })) : attempts
    );
    const failed = scenario === 'failed again in round 2';
    const expectedSaving = failed ? 4 : 2;
    assert.equal(diagnostic.savedMs, legacy ? 0 : expectedSaving);
    assert.equal(diagnostic.misses.length, Number(failed));
    const [view] = await t.services.projects.checkRules(id);
    assert.equal(view.jobs, Number(!legacy));
    assert.equal(view.failures, Number(failed));
  });
}

for (const scenario of [
  'unmatched change',
  'guard fallback',
  'smaller omission',
  'larger omission',
  'a target with fewer matching files',
]) {
  it(`retains conservative omission risk after ${scenario}`, async () => {
    await using t = await createTestServices();
    const subset = [{ ...checks[0], subset: ['{files}'] }, checks[1]];
    const id = await configuredProject(t.services, subset);
    const narrow = {
      ...rule,
      narrow: /** @type {const} */ ({ files: '{changed}' }),
    };
    const accepted = [
      'docs/a',
      ...Array.from({ length: 8 }, (_, i) => `tests/${i}.test.mjs`),
    ];
    const landed = Array.from({ length: 20 }, (_, i) => `docs/${i}`);
    const original = await plan({
      ...input,
      landed,
      files: accepted,
      checks: bindChecks(subset, [], demo),
      rules: [narrow],
    });
    await submit(t.services, id, original, [lint, measured(1)]);
    const [before] = await t.services.projects.checkRules(id);
    assert.equal(before.omittedTests, 8);
    const files =
      scenario === 'larger omission'
        ? [...accepted, 'tests/new.test.mjs']
        : accepted.slice(0, 3);
    const next = await plan({
      ...input,
      landed: scenario === 'a target with fewer matching files' ? [] : landed,
      paths: scenario === 'unmatched change' ? ['src/a'] : input.paths,
      special: scenario === 'guard fallback',
      files,
      checks: bindChecks(subset, [], demo),
      rules: [narrow],
    });
    await submit(t.services, id, next, [lint, measured(1)]);
    const [after] = await t.services.projects.checkRules(id);
    assert.equal(after.omittedTests, scenario === 'larger omission' ? 9 : 8);
    assert.ok(after.required.jobs >= before.required.jobs);
  });
}

for (const scenario of [
  'missing rule file',
  'explicit empty catalog',
  'unavailable rule file',
]) {
  it(`updates the current rule catalog for ${scenario} and preserves digest history`, async () => {
    await using t = await createTestServices();
    const id = await configuredProject(t.services, checks);
    const shadow = await plan({
      ...input,
      checks: bindChecks(checks, [], demo),
    });
    await submit(t.services, id, shadow, [lint, measured(1)]);
    const { digest } = shadow.rules[0];
    const observed = await snapshot(
      async args => {
        if (args[0] === 'ls-tree') {
          return scenario === 'missing rule file'
            ? ''
            : `${scenario === 'unavailable rule file' ? '120000' : '100644'} blob ${base}\t.vespiary/checks.yaml\0`;
        }
        return 'rules: []';
      },
      input,
      checks
    );
    await submit(t.services, id, observed, []);
    const current = await t.services.projects.checkRules(id);
    const unavailable = scenario === 'unavailable rule file';
    assert.equal(current.length, Number(unavailable));
    if (!unavailable) {
      await assert.rejects(
        t.services.projects.decideCheck(
          id,
          { digest, action: 'retire' },
          async () => {}
        ),
        /Rule changed/
      );
    }
    const states = await t.services.kv.get('check.rules', id);
    assert.equal(states[digest].jobs, 1);
  });
}

for (const scenario of [
  'omitted command replacement',
  'omitted reader replacement',
  'selected reader removal',
  'a move to a subdirectory',
]) {
  it(`invalidates accumulated proof after ${scenario}`, async () => {
    await using t = await createTestServices();
    const selected = scenario === 'selected reader removal';
    const bindings = [
      {
        command: checks[selected ? 0 : 1].command,
        reader: /** @type {const} */ ('node'),
      },
    ];
    const declarations = checks.map((c, i) =>
      selected && i === 0 ? { ...c, reader: bindings[0].reader } : c
    );
    const id = await configuredProject(t.services, declarations, bindings);
    const shadow = await plan({
      ...input,
      checks: bindChecks(declarations, bindings, demo),
    });
    const runs = selected
      ? [
          { ...target, index: 0, commandId: lint.commandId },
          { ...passed, index: 0, commandId: lint.commandId },
          measured(1),
        ]
      : [lint, target, passed];
    await submit(t.services, id, shadow, runs);
    const [before] = await t.services.projects.checkRules(id);
    assert.equal(before.jobs, 1);
    const next =
      scenario === 'omitted command replacement'
        ? [checks[0], { ...checks[1], command: ['different-test'] }]
        : declarations;
    const moved = scenario === 'a move to a subdirectory';
    await t.services.projects.update(
      id,
      moved
        ? { source: `${demo.source}/packages/demo` }
        : {
            providerOverrides: {
              checkSelection: { checks: next },
              mergeQueue: {
                checks: next.map(c => c.command),
                checkReaders:
                  scenario === 'omitted reader replacement'
                    ? [{ ...bindings[0], reader: 'junit' }]
                    : [],
              },
            },
          }
    );
    const [after] = await t.services.projects.checkRules(id);
    assert.notEqual(after.digest, before.digest);
    assert.equal(after.jobs, 0);
    if (moved) {
      const late = await submit(t.services, id, shadow, runs);
      assert.equal(late.reason, 'settings changed');
      const [current] = await t.services.projects.checkRules(id);
      assert.equal(current.jobs, 0);
    }
  });
}

for (const [scenario, selects, jobs, misses] of /** @type {const} */ ([
  ['union covers both omissions', 'unit', [0, 0], 0],
  ['union exercises both omissions', 'lint', [1, 1], 2],
])) {
  it(`credits each rule only when the ${scenario}`, async () => {
    await using t = await createTestServices();
    const id = await configuredProject(t.services, checks, checkReaders);
    const shadow = await plan({
      ...input,
      paths: ['docs/a', 'src/a'],
      rules: [
        rule,
        { ...rule, kind: 'code', match: ['src/**'], selects: [selects] },
      ],
      checks: comparisonChecks,
    });
    const diagnostic = await submit(t.services, id, shadow, [
      lint,
      target,
      first,
      blocked,
    ]);
    assert.deepEqual(
      diagnostic.proposal.selected.map(
        (/** @type {{name:string}} */ c) => c.name
      ),
      selects === 'unit' ? ['lint', 'unit'] : ['lint']
    );
    assert.equal(diagnostic.misses.length, misses);
    const views = await t.services.projects.checkRules(id);
    assert.deepEqual(
      views.map(view => view.jobs),
      jobs
    );
    assert.deepEqual(
      views.map(view => view.failures),
      jobs
    );
  });
}

it('leaves the evidence of a rule alone that the change does not touch', async () => {
  await using t = await createTestServices();
  const id = await configuredProject(t.services, checks, checkReaders);
  const shadow = await plan({
    ...input,
    rules: [rule, { ...rule, kind: 'code', match: ['src/**'] }],
    checks: comparisonChecks,
  });
  await submit(t.services, id, shadow, [lint, target, first, blocked]);
  const views = await t.services.projects.checkRules(id);
  assert.deepEqual(
    views.map(view => [view.kind, view.jobs, view.misses.length]),
    [
      ['docs', 1, 1],
      ['code', 0, 0],
    ]
  );
});
