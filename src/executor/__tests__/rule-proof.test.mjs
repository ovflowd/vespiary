import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import promises, {
  mkdir,
  mkdtempDisposable,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { startProof } from '#git/rule-proof.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { probesOf } from '../check-probe.mjs';
import { bindChecks, ruleDigest } from '../check-selection.mjs';
import { proofPlan } from '../check-snapshot.mjs';
import { placeOf, planProof } from '../rule-proof.mjs';
import { runProof } from '../run-proof.mjs';
import { createSupervisor } from '../supervisor.mjs';
import { restoreBuiltinsAfter } from './fixtures/builtin-mocks.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { AgentIo, WrapperRun } from '../types.d.ts' */
/** @import { Rule } from '../check-selection.mjs' */

const TESTS = 'src/__tests__';
/** Runs every test, or only the files it is given. */
const unit = [
  'sh',
  '-c',
  `[ $# = 0 ] && set -- ${TESTS}/*.test.mjs; exec "$NODE" --test --test-reporter=junit "$@"`.replace(
    '$NODE',
    process.execPath
  ),
  'unit',
];
/** The same without anything to read. */
const plain = unit.with(2, unit[2].replace('junit', 'dot'));
const checks = [
  { name: 'unit', command: unit, subset: ['{files}'] },
  { name: 'other', command: ['true'] },
];
/** @type {Rule} */
const right = {
  kind: 'code',
  match: ['src/*.mjs'],
  selects: ['unit'],
  narrow: { files: [`${TESTS}/*.test.mjs`] },
  by: 'person:a',
  why: 'The tests read every module.',
};
/** @type {Rule} */
const wrong = { ...right, narrow: { files: [`${TESTS}/a.test.mjs`] } };

const MODULE = `export const both = (a, b) => a && b;
export const same = (a, b) => a === b;
export const next = n => n + 1;
`;
/** @returns {Promise<void>} Confirmed */
const confirm = async () => {};

/** @param {string} name - Module under test
 * @param {string} [more] - Another case
 * @returns {string} A test that notices every change of the module */
const testOf = (name, more = '') => `import assert from 'node:assert/strict';
import { it } from 'node:test';
import { both, next, same } from '../${name}.mjs';
it('both', () => assert.equal(both(1, 0), 0));
it('same', () => assert.equal(same(1, 1), true));
it('next', () => assert.equal(next(1), 2));
${more}`;

/** @param {TestContext} t - Removes it
 * @param {Rule} rule - The rule on the target
 * @param {Record<string,string>} [extra] - Further files
 * @returns {Promise<string>} Committed repository */
async function repository(t, rule, extra = {}) {
  const root = await createSourceRepo();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, TESTS), { recursive: true });
  await mkdir(join(root, '.vespiary'));
  const files = {
    '.vespiary/checks.yaml': JSON.stringify({ rules: [rule] }),
    'src/a.mjs': MODULE,
    'src/b.mjs': MODULE,
    [`${TESTS}/a.test.mjs`]: testOf('a'),
    [`${TESTS}/b.test.mjs`]: testOf('b'),
    ...extra,
  };
  for (const [file, text] of Object.entries(files)) {
    await writeFile(join(root, file), text);
  }
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'code']);
  return root;
}

/** @param {string} root - Repository
 * @returns {(args:string[],input?:string)=>Promise<string>} Git as the daemon reads it */
const offline = root => async (args, input) =>
  execFileSync('git', ['-C', root, ...args], {
    input,
    encoding: input ? 'latin1' : 'utf8',
  });

/** Run the proof as the wrapper does, without a daemon.
 * @param {TestContext} t - Test
 * @param {{rule?:Rule,extra?:Record<string,string>,declared?:typeof checks,probes?:number,timeoutMs?:number,graceMs?:number,done?:string[],unnoticed?:string[],dirty?:boolean,edit?:(plan:any)=>void}} [options] - What differs
 * @returns {Promise<WrapperRun['proofResult']>} How it ended */
async function prove(
  t,
  {
    rule = right,
    extra,
    declared = checks,
    probes = 6,
    timeoutMs = 120000,
    graceMs = 20000,
    done,
    unnoticed,
    dirty = false,
    edit,
  } = {}
) {
  const root = await repository(t, rule, extra);
  const scratch = await mkdtempDisposable(join(tmpdir(), 'vsp-proof-'));
  t.after(() => scratch[Symbol.asyncDispose]());
  const readers = declared.map(c =>
    c.command[2]?.includes('junit') ? /** @type {const} */ ('node') : null
  );
  const bound = declared.map((c, i) => ({
    ...c,
    reader: readers[i] ?? undefined,
  }));
  const commit = git(root, ['rev-parse', 'HEAD']);
  const plan = await proofPlan(offline(root), { commit }, bound, {
    digest: ruleDigest(rule, bound),
    probes,
    done,
    unnoticed,
  });
  assert.ok(plan);
  edit?.(plan);
  const run = /** @type {WrapperRun} */ (
    /** @type {unknown} */ ({
      env: { PATH: process.env.PATH },
      checkDirs: { HOME: scratch.path, TMPDIR: scratch.path },
      mask: { mask: String },
      files: { dir: scratch.path, scratch: scratch.path },
      spec: {
        workspaceRoot: root,
        cwd: root,
        checks: declared.map(c => c.command),
        readers,
        checksEnv: ['PATH'],
        proof: { ...plan, timeoutMs },
      },
    })
  );
  using supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(scratch.path, 'stop'),
  });
  const io = /** @type {AgentIo} */ (
    /** @type {unknown} */ ({
      output: {
        /** @returns {boolean} Room for more */
        write: () => true,
      },
      collector: {
        /** @param {string} text - Error
         * @returns {never} */
        noteError: text => assert.fail(text),
      },
    })
  );
  const exit = await runProof(run, supervisor, io, graceMs);
  assert.equal(exit.code, 0);
  if (!dirty) {
    assert.equal(git(root, ['status', '--porcelain']), '');
  }
  assert.equal(run.checkRuns, undefined);
  return run.proofResult;
}

it('passes a right rule after the needed number of caught changes', async t => {
  const result = await prove(t);
  assert.equal(result?.state, 'passed');
  assert.equal(result.caught.length, 6);
  assert.equal(new Set(result.caught.map(p => p.file + p.line)).size, 6);
  // The first round takes another file each time.
  assert.notEqual(result.caught[0].file, result.caught[1].file);
});

/** Changes that `a.test.mjs` notices, enough for a proof on their own. */
const MANY = `export const f = (a, b) => [
  a === b,
  a !== b,
  a && b,
  a || b,
  a < b,
  a > b,
  a <= b,
  a >= b,
];
`;
const MANY_TEST = `import assert from 'node:assert/strict';
import { it } from 'node:test';
import { f } from '../a.mjs';
it('f', () => {
  assert.deepEqual(f(1, 1), [true, false, 1, 1, false, false, true, true]);
  assert.deepEqual(f(0, 1), [false, true, 0, 1, true, false, true, false]);
});
`;
const NOTHING = `import { it } from 'node:test';\nit('nothing', () => {});\n`;
const many = { 'src/a.mjs': MANY, [`${TESTS}/a.test.mjs`]: MANY_TEST };
/** A module that no longer loads, or never answers, once it is changed. */
const crash = {
  'src/b.mjs': `const size = 3;
if (size !== 3) {
  throw new Error('bad size');
}
export const b = size;
`,
  [`${TESTS}/b.test.mjs`]: `import assert from 'node:assert/strict';
import { it } from 'node:test';
import { b } from '../b.mjs';
it('b', () => assert.equal(b, 3));
`,
};
const hang = {
  'src/b.mjs': `export const ready = () => new Promise(done => {
  if (1 === 1) {
    done();
  }
});
`,
  [`${TESTS}/b.test.mjs`]: `import { it } from 'node:test';
import { ready } from '../b.mjs';
it('b', { timeout: 500 }, async () => {
  setTimeout(() => {}, 1000);
  await ready();
});
`,
};
for (const [why, files, command] of /** @type {const} */ ([
  ['crashes', crash, unit],
  ['runs out of time', hang, unit],
  ['fails in a check without a reader', crash, plain],
])) {
  const declared = [{ ...checks[0], command: [...command] }, checks[1]];
  it(`misses a left-out test that ${why}`, async t => {
    const result = await prove(t, {
      rule: wrong,
      declared,
      extra: { ...many, ...files },
    });
    assert.equal(result?.state, 'missed');
    assert.equal(result.missed?.file, 'src/b.mjs');
    assert.deepEqual(result.missed.checks, ['unit']);
  });

  it(`counts a selected test that ${why}`, async t => {
    const result = await prove(t, {
      declared,
      extra: { ...many, ...files },
      probes: 9,
    });
    assert.equal(result?.missed, undefined);
    assert.ok(result?.caught.some(p => p.file === 'src/b.mjs'));
  });
}

it('runs the full set once for a change that a selected test notices', async t => {
  const log = join(tmpdir(), `vsp-proof-runs-${process.pid}`);
  t.after(() => rm(log, { force: true }));
  const command = unit.with(2, `echo $# >> ${log}; ${unit[2]}`);
  const result = await prove(t, {
    declared: [{ ...checks[0], command }, checks[1]],
  });
  assert.equal(result?.caught.length, 6);
  const lines = await readFile(log, 'utf8');
  const whole = lines.split('\n').filter(line => line === '0');
  assert.equal(whole.length, 8, 'once per change, and before and after');
  // The first caught change shows that the shorter run can fail and pass.
  assert.equal(lines.trim().split('\n').length - whole.length, 2);
});

it('does not count a change that only a whole check notices', async t => {
  const result = await prove(t, {
    rule: { ...wrong, selects: ['unit', 'other'] },
    declared: [
      checks[0],
      { name: 'other', command: ['git', 'diff', '--quiet'] },
    ],
    extra: {
      [`${TESTS}/a.test.mjs`]: NOTHING,
      [`${TESTS}/b.test.mjs`]: NOTHING,
    },
  });
  assert.equal(result?.state, 'short');
  assert.deepEqual(result.caught, []);
});

it('stops at the first change whose failure the rule leaves out', async t => {
  const result = await prove(t, { rule: wrong });
  assert.equal(result?.state, 'missed');
  assert.equal(result.missed?.file, 'src/b.mjs');
  assert.ok(result.missed.line > 0);
  assert.deepEqual(result.missed.checks, ['unit']);
  assert.ok(result.caught.length < 2);
});

it('misses a whole check that the rule leaves out', async t => {
  const other = `const { next } = await import(process.cwd() + '/src/a.mjs'); process.exit(next(1) === 2 ? 0 : 1)`;
  const result = await prove(t, {
    declared: [
      checks[0],
      {
        name: 'other',
        command: [process.execPath, '--input-type=module', '-e', other],
      },
    ],
  });
  assert.equal(result?.state, 'missed');
  assert.deepEqual(result.missed?.checks, ['other']);
});

it('counts no change that every check survives', async t => {
  const result = await prove(t, {
    extra: { 'src/b.mjs': `${MODULE}export const unread = n => n - 1;\n` },
    probes: 7,
  });
  assert.equal(result?.state, 'short');
  assert.equal(result.caught.length, 6);
  assert.deepEqual(
    result.unnoticed.map(p => [p.file, p.line]),
    [['src/b.mjs', 4]]
  );
  assert.deepEqual(result.unclear, []);
});

it('gives no proof when the target fails unchanged', async t => {
  const result = await prove(t, {
    extra: {
      [`${TESTS}/b.test.mjs`]: testOf(
        'b',
        `it('broken', () => assert.fail('no'));`
      ),
    },
  });
  assert.equal(result?.state, 'unclean');
  assert.deepEqual(result.failed, ['unit']);
  assert.deepEqual([result.caught, result.unnoticed], [[], []]);
});

it('says that it reached its limit, also when a check hangs', async t => {
  const result = await prove(t, {
    declared: [checks[0], { name: 'other', command: ['sleep', '60'] }],
    timeoutMs: 1500,
  });
  assert.equal(result?.state, 'paused');
  assert.deepEqual(result.caught, []);
});

it('plans nothing for a rule the target no longer has', async t => {
  const root = await repository(t, right);
  const plan = await proofPlan(
    offline(root),
    { commit: git(root, ['rev-parse', 'HEAD']) },
    checks,
    { digest: 'f'.repeat(64), probes: 6 }
  );
  assert.equal(plan, undefined);
});

it('goes on with other places than the jobs before', async t => {
  const all = await prove(t);
  const places = all?.caught.map(placeOf) ?? [];
  const done = places.slice(0, 2);
  const next = await prove(t, {
    probes: 9,
    done,
    unnoticed: places.slice(2, 3),
  });
  assert.equal(next?.state, 'short');
  const tried = next.caught.map(placeOf);
  assert.deepEqual(tried.toSorted(), places.slice(3).toSorted());
});

it('keeps the finished changes when the time runs out', async t => {
  const log = join(tmpdir(), `vsp-proof-slow-${process.pid}`);
  t.after(() => rm(log, { force: true }));
  // The fifth run, for the second change, hangs until the limit of the job.
  const slow = `echo x >> ${log}; [ "$(wc -l < ${log})" -ne 5 ] || sleep 60; ${unit[2]}`;
  const result = await prove(t, {
    declared: [{ ...checks[0], command: unit.with(2, slow) }, checks[1]],
    graceMs: 120000,
    timeoutMs: 20000,
  });
  assert.equal(result?.state, 'paused');
  assert.equal(result.caught.length, 1);
  assert.deepEqual(result.unnoticed, []);
});

it('ends a single change that takes far too long and goes on', async t => {
  const log = join(tmpdir(), `vsp-proof-hang-${process.pid}`);
  t.after(() => rm(log, { force: true }));
  const slow = `echo x >> ${log}; [ "$(wc -l < ${log})" -ne 2 ] || sleep 100; ${unit[2]}`;
  const result = await prove(t, {
    declared: [{ ...checks[0], command: unit.with(2, slow) }, checks[1]],
    graceMs: 2000,
  });
  assert.equal(result?.state, 'short');
  assert.equal(result.caught.length, 5);
  assert.equal(result.unclear.length, 1);
});

it('does not trust a shorter check that is not shorter', async t => {
  const whole = `exec ${process.execPath} --test --test-reporter=junit ${TESTS}/*.test.mjs`;
  const result = await prove(t, {
    rule: wrong,
    declared: [
      { ...checks[0], command: ['sh', '-c', whole, 'unit'] },
      checks[1],
    ],
    extra: { ...many, ...crash },
    probes: 9,
  });
  assert.equal(result?.missed, undefined);
  assert.deepEqual(result?.caught, []);
  assert.equal(result.unclear.length, 9);
});

let counters = 0;
/** @param {TestContext} t - Removes it
 * @returns {string} A file that a check appends to on each run */
function counter(t) {
  const file = join(tmpdir(), `vsp-proof-${process.pid}-${counters++}`);
  t.after(() => rm(file, { force: true }));
  return file;
}
/** @param {string} file - Its counter
 * @param {number} most - Runs that pass
 * @returns {string} A test that fails from then on, whatever the code does */
const clock = (file, most) => `import assert from 'node:assert/strict';
import { it } from 'node:test';
import { appendFileSync, readFileSync } from 'node:fs';
it('clock', () => {
  appendFileSync('${file}', 'x');
  assert.ok(readFileSync('${file}', 'utf8').length <= ${most});
});
`;

describe('a target that turns red while the proof runs', () => {
  it('is no miss in a check the rule leaves out', async t => {
    const log = counter(t);
    const red = `echo x >> ${log}; [ "$(wc -l < ${log})" -le 3 ]`;
    const result = await prove(t, {
      declared: [checks[0], { name: 'other', command: ['sh', '-c', red] }],
    });
    assert.equal(result?.state, 'unclean');
    assert.deepEqual(result.failed, ['other']);
    assert.deepEqual([result.caught, result.unnoticed], [[], []]);
  });

  it('is no miss in a test the rule leaves out', async t => {
    const result = await prove(t, {
      rule: { ...wrong, match: ['src/a.mjs'] },
      extra: { ...many, [`${TESTS}/clock.test.mjs`]: clock(counter(t), 3) },
    });
    assert.equal(result?.state, 'unclean');
    assert.deepEqual(result.caught, []);
  });

  it('earns no credit for a selected test', async t => {
    const result = await prove(t, {
      extra: {
        [`${TESTS}/a.test.mjs`]: clock(counter(t), 2),
        [`${TESTS}/b.test.mjs`]: NOTHING,
      },
    });
    assert.equal(result?.state, 'unclean');
    assert.deepEqual(result.failed, ['unit']);
    assert.deepEqual(result.caught, []);
  });

  it('keeps the credit when only one run at the end fails', async t => {
    const log = counter(t);
    // Once at the start, once for each of six changes, then at the end.
    const once = `echo x >> ${log}; [ "$(wc -l < ${log})" -ne 8 ]`;
    const result = await prove(t, {
      declared: [checks[0], { name: 'other', command: ['sh', '-c', once] }],
    });
    const runs = await readFile(log, 'utf8');
    assert.equal(runs.trim().split('\n').length, 9);
    assert.equal(result?.state, 'passed');
    assert.equal(result.caught.length, 6);
  });

  it('earns no credit when the time runs out either', async t => {
    const log = counter(t);
    // Passes first, then always fails. The fourth run hangs.
    const script = `echo x >> ${log}; n=$(wc -l < ${log}); [ "$n" -ne 5 ] || sleep 60; ${unit[2]}`;
    const result = await prove(t, {
      declared: [{ ...checks[0], command: unit.with(2, script) }, checks[1]],
      extra: {
        [`${TESTS}/a.test.mjs`]: clock(counter(t), 1),
        [`${TESTS}/b.test.mjs`]: NOTHING,
      },
      graceMs: 120000,
      timeoutMs: 20000,
    });
    assert.deepEqual(result?.caught, []);
  });
});

it('reaches the last lines among files without any', async t => {
  /** @type {Record<string,string>} */
  const extra = {};
  for (let i = 0; i < 10; i++) {
    extra[`src/names${i}.mjs`] = `export const NAME = 'n${i}';\n`;
  }
  // Every other file already has a line that counts.
  const first = await prove(t, { probes: 2 });
  const done = first?.caught.map(placeOf);
  const result = await prove(t, { probes: 1, done, extra });
  assert.equal(result?.state, 'passed');
});

it('tries the shorter run without the change for each list of files', async t => {
  /** @param {string} name - Module that no longer loads once changed
   * @returns {Record<string,string>} It and its test */
  const module = name => ({
    [`src/${name}.mjs`]: `const size = 3;
if (size !== 3) {
  throw new Error('${name}');
}
export const v = size;
`,
    [`${TESTS}/${name}.test.mjs`]: `import { it } from 'node:test';
import '../${name}.mjs';
it('${name}', () => {});
`,
  });
  const command = unit.with(2, `[ $# = 0 ] && export ALL=1; ${unit[2]}`);
  const result = await prove(t, {
    declared: [{ ...checks[0], command }, checks[1]],
    probes: 9,
    extra: {
      ...module('a'),
      ...module('b'),
      [`${TESTS}/alone.test.mjs`]: `import assert from 'node:assert/strict';
import { it } from 'node:test';
it('alone', () => assert.ok(process.env.ALL));
`,
    },
    // The files for `b.mjs` fail by themselves.
    edit: plan => {
      for (const entry of plan.files) {
        const test = entry.file === 'src/a.mjs' ? 'a' : 'alone';
        entry.omits = true;
        entry.selected = [
          { name: 'unit', files: [`./${TESTS}/${test}.test.mjs`] },
        ];
      }
    },
  });
  assert.ok(result?.caught.every(p => p.file === 'src/a.mjs'));
});

it('does not pass with a shorter command that runs nothing', async t => {
  const command = unit.with(2, `[ "$1" = --files ] && exit 0; ${unit[2]}`);
  const result = await prove(t, {
    declared: [
      { name: 'unit', command, subset: ['--files', '{files}'] },
      checks[1],
    ],
  });
  assert.equal(result?.state, 'short');
  assert.deepEqual(result.caught, []);
});

for (const last of [2, 3]) {
  it(`does not take ${last - 1} random failures for a miss`, async t => {
    const log = counter(t);
    // Fails from the first run with a change on, for a while.
    const flaky = `echo x >> ${log}; n=$(wc -l < ${log}); [ "$n" -lt 2 ] || [ "$n" -gt ${last} ]`;
    const result = await prove(t, {
      declared: [checks[0], { name: 'other', command: ['sh', '-c', flaky] }],
    });
    assert.equal(result?.state, 'passed');
  });
}

it('is no miss when another left-out test fails the second time', async t => {
  const log = counter(t);
  // With a change in place, two tests take turns with failing.
  const turns = `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';
import { appendFileSync, readFileSync } from 'node:fs';
const { status } = spawnSync('git', ['diff', '--quiet']);
if (status) appendFileSync('${log}', 'x');
const turn = status && 1 + (readFileSync('${log}', 'utf8').length % 2);
it('one', () => assert.notEqual(turn, 1));
it('two', () => assert.notEqual(turn, 2));
`;
  const result = await prove(t, {
    rule: { ...wrong, match: ['src/a.mjs'] },
    extra: { [`${TESTS}/turns.test.mjs`]: turns },
  });
  assert.equal(result?.missed, undefined);
  assert.equal(result?.unclear.length, 3);
});

it('does not trust a report that lists fewer tests than before', async t => {
  const command = unit.with(2, `[ $# = 0 ] && export ALL=1; ${unit[2]}`);
  const result = await prove(t, {
    rule: wrong,
    declared: [{ ...checks[0], command }, checks[1]],
    extra: {
      'src/b.mjs': 'export const size = 1 === 1 ? 3 : 4;\n',
      // Fails for `b.mjs` too, but only when all tests run.
      [`${TESTS}/a.test.mjs`]: testOf(
        'a',
        `import { size } from '../b.mjs';
it('size', () => assert.ok(size === 3 || !process.env.ALL));`
      ),
      // Vanishes from the report instead of failing.
      [`${TESTS}/b.test.mjs`]: `import { it } from 'node:test';
import { size } from '../b.mjs';
for (let i = 1; i < size; i++) if (size === 3) it(\`b\${i}\`, () => {});
`,
    },
  });
  assert.equal(result?.state, 'missed');
  assert.equal(result.missed?.file, 'src/b.mjs');
});

it('offers files with fewer tried lines first, and says if there are more', async t => {
  const root = await repository(t, right, {
    'src/c.mjs': MODULE,
    'src/d.mjs': MODULE,
    'src/e.mjs': MODULE,
  });
  const digest = ruleDigest(right, checks);
  const commit = git(root, ['rev-parse', 'HEAD']);
  /** @param {string[]} [done] - Places of earlier jobs
   * @returns {ReturnType<typeof proofPlan>} The next plan */
  const next = done =>
    proofPlan(offline(root), { commit }, checks, { digest, probes: 1, done });
  const first = await next();
  assert.equal(first?.files.length, 4);
  assert.equal(first.more, true);
  const [{ file }] = first.files;
  const [probe] = probesOf(file, MODULE, 'seed');
  const second = await next([placeOf(probe)]);
  assert.equal(
    second?.files.some(f => f.file === file),
    false
  );
});

for (const [why, script] of [
  ['a report nobody can read', 'echo junit'],
  ['a changed file of the rule', `echo "// $$" >> src/a.mjs; ${unit[2]}`],
]) {
  it(`gives no proof for a clean run with ${why}`, async t => {
    const result = await prove(t, {
      declared: [{ ...checks[0], command: unit.with(2, script) }, checks[1]],
      dirty: true,
    });
    assert.equal(result?.state, 'unclean');
    assert.deepEqual([result.caught, result.unnoticed], [[], []]);
  });
}

it('stops when a change leaves other files behind', async t => {
  const leave = `[ -z "$(git diff --name-only)" ] || echo x > left.txt`;
  const result = await prove(t, {
    declared: [checks[0], { name: 'other', command: ['sh', '-c', leave] }],
    dirty: true,
  });
  assert.equal(result?.state, 'leftover');
  assert.deepEqual(result.caught, []);
  assert.equal(result.unnoticed.length, 1);
});

it('fails the job on a full disk instead of judging the change', async t => {
  t.mock.method(promises, 'statfs', async () => ({ bavail: 1, bsize: 4096 }));
  syncBuiltinESMExports();
  restoreBuiltinsAfter(t);
  const full = `git diff --quiet || { echo "write: No space left on device"; exit 1; }`;
  const failing = prove(t, {
    declared: [checks[0], { name: 'other', command: ['sh', '-c', full] }],
  });
  await assert.rejects(failing, /ENOSPC/);
});

it('plans for a rule with guards, but not for files that run everything', async t => {
  /** @type {Rule} */
  const guarded = {
    ...right,
    guards: ['no-edit-of-landed'],
    narrow: {
      files: [`${TESTS}/a.test.mjs`],
      widen: { 'src/b.mjs': 'all' },
    },
  };
  const root = await repository(t, guarded);
  const plan = await proofPlan(
    offline(root),
    { commit: git(root, ['rev-parse', 'HEAD']) },
    [checks[0]],
    { digest: ruleDigest(guarded, [checks[0]]), probes: 6 }
  );
  assert.deepEqual(
    plan?.files.map(f => f.file),
    ['src/a.mjs']
  );
  assert.equal(plan.more, false);
});

it('runs as a check job that leaves nothing in the project', async t => {
  const h = await createExecutorHarness();
  // Changes of such a file run everything, whatever the rule says.
  const full = { ...right, kind: 'settings', match: ['src/*.config.js'] };
  const source = await repository(t, right, {
    '.vespiary/checks.yaml': JSON.stringify({ rules: [right, full] }),
    'src/app.config.js': 'module.exports = { a: 1 === 1 };\n',
  });
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const { services } = h;
  await services.settings.update('swarm', { provider: 'claude' });
  const { id: project } = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    providerOverrides: {
      mergeQueue: {
        checks: checks.map(c => c.command),
        checkReaders: [{ command: unit, reader: 'node' }],
      },
      checkSelection: { checks },
    },
  });
  const current = await services.projects.get(project);
  const bound = bindChecks(
    checks,
    [{ command: unit, reader: 'node' }],
    current
  );
  const digest = ruleDigest(right, bound);
  const gone = { ...right, why: 'Only the primary still knows this one.' };
  const other = ruleDigest(gone, bound);
  const third = ruleDigest(full, bound);
  await services.kv.set('check.catalog', project, [
    { rule: right, digest, count: 2, paths: [], probeable: 'all' },
    { rule: gone, digest: other, count: 2, paths: [], probeable: 'all' },
    { rule: full, digest: third, count: 1, paths: [], probeable: 'some' },
  ]);
  const before = git(source, ['for-each-ref']);
  const ctx = /** @type {any} */ (h.ctx);
  await startProof(ctx, current, digest, confirm);
  await assert.rejects(startProof(ctx, current, digest, confirm), /already/);
  await startProof(ctx, current, other, confirm);
  await startProof(ctx, current, third, confirm);
  const asked = await services.projects.checkRules(project);
  const [id, late, last] = asked.map(rule => String(rule.lastProof?.job));
  assert.equal(asked[0].lastProof?.state, 'running');
  await executor.start();
  const done = await waitForState(services, id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.metadata.proofResult.state, 'passed');
  assert.equal(done.metadata.checkShadow, undefined);
  assert.equal(done.metadata.committed, undefined);
  const failed = await waitForState(services, late, ['failed', 'parked']);
  assert.match(String(failed.error), /no longer have this check rule/);
  const short = await waitForState(services, last, ['succeeded', 'failed']);
  assert.equal(short.metadata.proofResult?.state, 'short', short.error ?? '');
  const [rule, lost, set] = await services.projects.checkRules(project);
  assert.equal(set.missing.probes, 0);
  assert.equal(rule.probes, rule.required.probes);
  assert.deepEqual([rule.missing.probes, rule.missing.failures], [0, 0]);
  assert.deepEqual([rule.status, rule.jobs], ['draft', 0]);
  assert.equal(lost.lastProof?.state, 'ended');
  assert.equal(git(source, ['for-each-ref']), before);
  assert.equal(git(source, ['status', '--porcelain']), '');
  const clone = h.paths.repo('demo');
  assert.doesNotMatch(git(clone, ['for-each-ref']), new RegExp(id));
  const text = await readFile(join(source, 'src/a.mjs'), 'utf8');
  assert.equal(text, MODULE);
});

for (const [answer, more] of /** @type {const} */ ([
  ['no answer', true],
  ['everything', false],
])) {
  it(`plans ${more ? 'another job' : 'no other job'} when the import graph gives ${answer}`, async () => {
    /** @type {Rule} */
    const rule = { ...right, narrow: { adapter: 'node-es-modules' } };
    const files = ['src/a.mjs', 'src/b.mjs', `${TESTS}/a.test.mjs`];
    const plan = await planProof(
      { commit: 'a'.repeat(40), files, rules: [rule], checks },
      { digest: ruleDigest(rule, checks), probes: 1 },
      {
        /** @returns {Promise<string[]>} Affected tests */
        adapter: async () => {
          if (more) {
            throw new Error('No answer');
          }
          return [];
        },
        /** @param {string[]} kind - Files of the rule
         * @returns {Promise<Map<string,string>>} Their text */
        read: async kind => new Map(kind.map(file => [file, MODULE])),
      }
    );
    assert.deepEqual(plan?.files, []);
    assert.equal(plan.more, more);
  });
}

it('goes on another time when the plan has no answer yet', async t => {
  for (const more of [true, false]) {
    const result = await prove(t, {
      edit: plan => Object.assign(plan, { files: [], more }),
    });
    assert.equal(result?.state, more ? 'paused' : 'short');
  }
});
