import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { validateFindings } from '#src/review/contract.mjs';

import { countsOf, tallyOf } from '../check-plan-records.mjs';
import {
  choose,
  parsePlan,
  planNote,
  setsUpChecks,
  withoutPlan,
} from '../check-plan.mjs';
import { stepsOf } from '../check-steps.mjs';
import { parseReview } from '../job-model.mjs';
import { readRound } from '../review/convergence.mjs';

/** @import { Choice, StepFacts, Proposal } from '../check-plan.mjs' */

const names = new Set(['e2e', 'unit']);
const block = (/** @type {string[]} */ ...lines) =>
  ['```vespiary-plan', ...lines, '```'].join('\n');
const review = '```vespiary-review\n{}\n```';
const report = (/** @type {string} */ plan) =>
  `Looks fine.\n\n${plan}\n\n${review}`;

/** @param {object} [step] - What differs for e2e
 * @returns {ReturnType<typeof stepsOf>['steps']} lint always, e2e and unit */
const steps = step => {
  const checks = ['lint', 'e2e', 'unit'].map(name => ['npm', 'run', name]);
  const listed = [
    { name: 'e2e', command: checks[1], run: 'when-it-matters', ...step },
    {
      name: 'unit',
      command: checks[2],
      run: 'when-it-matters',
      subset: ['node', '--test', '{files}'],
      tests: ['test/*.js'],
    },
  ];
  const providerOverrides = { checkSteps: { steps: listed } };
  return stepsOf({ checks }, { providerOverrides }).steps;
};

/** @param {Partial<StepFacts>} [more] - What differs
 * @returns {StepFacts} A slow step that always passed, and nothing against it */
const facts = more => ({
  when: false,
  editsTests: [],
  deletesTest: false,
  required: false,
  failedHere: false,
  wrongHere: false,
  runs: 24,
  unclear: false,
  waiting: false,
  usualMs: 600_000,
  failed: 0,
  stopped: 0,
  ...more,
});

/** @param {Record<string,[Proposal['how'],number,string?]>} said - By step
 * @returns {Map<string,Proposal>} A reviewer's plan */
const plan = said =>
  new Map(
    Object.entries(said).map(([name, [how, sure, text = '']]) => [
      name,
      { how, sure, text },
    ])
  );

/** @param {Partial<StepFacts>} more - About e2e
 * @param {{how?:Proposal['how'],step?:object,all?:string,sure?:number}} [options] - The rest
 * @returns {string} What becomes of e2e */
const e2e = (more, { how = 'skip', step, all, sure = 99 } = {}) => {
  const list = steps(step);
  const { left, kept } = choose(list, [facts(), facts(more), facts()], {
    proposals: plan({ e2e: [how, sure] }),
    all,
  });
  return left[0]?.how ?? kept[0].why;
};

describe('the plan block of a review', () => {
  it('reads only one block right before the findings', () => {
    const lines = block(
      'e2e: skip 97 Only the price model changed.',
      'unit: only 98 test/a.js test/b.js'
    );
    assert.deepEqual(
      [...parsePlan(report(lines), names)],
      [
        [
          'e2e',
          { how: 'skip', sure: 97, text: 'Only the price model changed.' },
        ],
        ['unit', { how: 'only', sure: 98, text: 'test/a.js test/b.js' }],
      ]
    );
  });

  it('takes a quoted, repeated, misplaced or broken block for none', () => {
    const good = block('e2e: skip 99 no page');
    for (const text of [
      report(`> \`\`\`vespiary-plan\n> e2e: skip 99\n> \`\`\``),
      report(`${good}\n\n${good}`),
      `${good}\n\nMore text.\n\n${review}`,
      `${review}\n\n${good}`,
      report(block('e2e: skip 99', 'e2e: skip 99')),
      report(block('lint: skip 99')),
      report(block('e2e: skip 101')),
      report(block('e2e: skip')),
      report('```vespiary-plan\ne2e: skip 99'),
    ]) {
      assert.equal(parsePlan(text, names).size, 0, text);
    }
  });
});

const head = 'a'.repeat(40);
const admits = 'I was unable to inspect the repository.';
const asked = `Answer with a \`\`\`vespiary-plan block.`;

/** @param {string} prose - Before the findings
 * @returns {string} A complete report of a review without findings */
const reviewed = prose => {
  const inspected = {
    sha: head,
    files: ['a'],
    checks: [{ command: 'read', result: 'ok' }],
  };
  const json = {
    version: 1,
    head,
    status: 'complete',
    inspected,
    findings: [],
  };
  return `${prose}\n\n\`\`\`vespiary-review\n${JSON.stringify(json)}\n\`\`\``;
};

/** @param {string} answer - Of a reviewer
 * @param {string} [prompt] - What it was asked
 * @returns {string|undefined} Why it is refused */
const refused = (answer, prompt) =>
  validateFindings(withoutPlan(answer, prompt), head, ['a'], head).reason;

const reason = 'e2e: skip 99 No page. Could not inspect the code of the pages.';

describe('the review gate', () => {
  it('never refuses an asked review for a reason in the plan', () => {
    assert.equal(refused(reviewed(block(reason)), asked), undefined);
  });

  it('judges the block as prose unless the reviewer was asked for it', () => {
    assert.match(String(refused(reviewed(block(reason)), 'Review')), /incomp/);
  });

  it('hides no admitted incomplete inspection in a plan fence', () => {
    for (const prose of [
      block(admits),
      block('e2e: skip 90 x', '', admits),
      `\`\`\`vespiary-plan\ne2e: skip 90 x\n\n${admits}\n\n\`\`\`diff\n+x\n\`\`\``,
      `${block(reason)}\n\n${admits}`,
      `${block(reason)}\n\nMore text.`,
    ]) {
      for (const prompt of [asked, 'Review']) {
        assert.match(String(refused(reviewed(prose), prompt)), /incomp/, prose);
      }
    }
  });

  it('reads it so for the stored job and for the round', () => {
    const answer = reviewed(block(reason));
    const row = { review_root: 'w', metadata: '{}', reviewFiles: ['a'] };
    const verdict = (/** @type {string} */ prompt) =>
      parseReview({ ...row, prompt }, answer, head, head).verdict;
    assert.equal(verdict(asked), 'APPROVED');
    assert.equal(verdict('Review'), 'review failed');
    const context = {
      work: { id: 'w', metadata: { commit: head } },
      data: { history: [] },
      policy: { convergence: 'converge' },
    };
    const metadata = { baseCommit: head, reviewFiles: ['a'] };
    const job = { id: 'r', prompt: asked, metadata };
    const round = readRound(
      /** @type {any} */ (context),
      /** @type {any} */ (job),
      answer
    );
    assert.equal(round.verdict, 'APPROVED', round.reviewFailure);
  });
});

/** @param {Partial<StepFacts>} more - About unit
 * @param {object} [step] - About its step
 * @returns {Choice} For `only` of unit */
const only = (more, step) => {
  const list = steps();
  Object.assign(list[2], step);
  return choose(list, [facts(), facts(), facts(more)], {
    proposals: plan({ unit: ['only', 98, 'test/a.js'] }),
  });
};

describe('the floor', () => {
  it('leaves out what nothing speaks against', () => {
    assert.equal(e2e({}), 'skip');
  });

  it('knows manifests, lock files and test setups of many languages', () => {
    const files = [
      'Package.swift Package.resolved mix.exs mix.lock pubspec.yaml pubspec.lock',
      'App/App.csproj packages.lock.json Directory.Packages.props global.json',
      'CMakeLists.txt meson.build flake.nix flake.lock go.work BUILD.bazel',
      'MODULE.bazel Podfile Podfile.lock gradle.lockfile gradle/libs.versions.toml',
      'environment.yml constraints.txt requirements/base.txt pdm.lock',
      'rust-toolchain.toml rust-toolchain jest.setup.js vitest.setup.ts',
      'test/setup.js .env.test build.zig build.sbt src/setupTests.js',
    ]
      .join(' ')
      .split(' ');
    assert.deepEqual(
      files.filter(file => !setsUpChecks(file)),
      []
    );
    const code =
      'src/cli/commands/setup.mjs docs/build.md web/lock.mjs a'.split(' ');
    assert.deepEqual(code.filter(setsUpChecks), []);
  });

  it('never leaves out a step set to always', () => {
    const { left, kept } = choose(steps(), [facts(), facts(), facts()], {
      proposals: plan({ 'npm run lint': ['skip', 100] }),
    });
    assert.deepEqual([left, kept], [[], []]);
  });

  /** @type {[string,Partial<StepFacts>,RegExp,object?][]} */
  const rules = [
    ['its when', { when: true }, /watches/],
    ['a required GitHub check', { required: true }, /GitHub/],
    ['a failure in this work', { failedHere: true }, /failed in this work/],
    ['a wrong choice lately', { wrongHere: true }, /wrongly left out/],
    ['a deleted test', { deletesTest: true }, /removes/],
    ['an edited test', { editsTests: ['test/a.js'] }, /edits/],
    ['few results', { runs: 9 }, /too few/],
    ['no result since a pass', { unclear: true }, /without a result/],
    ['no later result', { waiting: true }, /no later result/],
    ['a quick step', { usualMs: 59_000 }, /less than a minute/],
    [
      'tests it picks itself',
      {},
      /picks its own tests/,
      { step: { selects: true } },
    ],
    ['a change that runs all', {}, /^touches$/, { all: 'touches' }],
  ];
  for (const [rule, more, why, options] of rules) {
    it(`runs a step for ${rule}`, () => {
      assert.match(e2e(more, options), why);
    });
  }

  it('runs a part of a step only with valid files, and adds edited tests', () => {
    const { left } = only({ files: ['test/a.js'], editsTests: ['test/b.js'] });
    assert.deepEqual(left[0].files, ['test/a.js', 'test/b.js']);
    assert.match(only({}).kept[0].why, /not all tests/);
  });

  it('holds for a part of a step unless the project allows to shorten', () => {
    const files = ['test/a.js'];
    assert.equal(only({ files, when: true }).left.length, 0);
    assert.equal(only({ files, when: true }, { shorten: true }).left.length, 1);
    for (const more of [
      { wrongHere: true },
      { deletesTest: true },
      { runs: 1 },
    ]) {
      const choice = only({ files, when: true, ...more }, { shorten: true });
      assert.equal(choice.left.length, 0, JSON.stringify(more));
    }
  });

  it('runs the riskiest steps until the rest adds up to at most 10 %', () => {
    const { left, kept } = choose(steps(), [facts(), facts(), facts()], {
      proposals: plan({ e2e: ['skip', 93], unit: ['skip', 95] }),
    });
    assert.deepEqual(
      left.map(item => item.name),
      ['unit']
    );
    assert.match(kept[0].why, /too much of a risk/);
  });

  it('runs the quickest step if nothing else would run', () => {
    const list = steps().slice(1);
    const { left } = choose(list, [facts({ usualMs: 90_000 }), facts()], {
      proposals: plan({ e2e: ['skip', 100], unit: ['skip', 100] }),
    });
    assert.deepEqual(
      left.map(item => item.name),
      ['unit']
    );
  });

  it('leaves a step after landing to the project, without an estimate', () => {
    const list = steps({ run: 'after-landing' });
    const { left } = choose(list, [facts(), facts(), facts()], {
      proposals: new Map(),
    });
    assert.deepEqual(
      left.map(item => [item.name, item.how, item.sure]),
      [['e2e', 'later', null]]
    );
  });
});

/** @param {'held'|'wrong'|'unknown'|undefined} end - What came of it
 * @param {boolean} [estimated] - Whether a reviewer estimated it
 * @returns {Parameters<typeof tallyOf>[0][number]} A plan of one check */
const item = (end, estimated = true) => ({
  entry: 'j',
  sha: 'a',
  at: 0,
  branch: 'main',
  folder: '',
  left: [{ name: 'e2e', items: [], run: [], estimated, end }],
});

/** @param {string} sha - Of the plan
 * @param {'held'|'wrong'|'unknown'|undefined} end - What came of it
 * @param {{on?:string,trial?:boolean}} [more] - Where it ran
 * @returns {Parameters<typeof countsOf>[0][number]} A plan of `e` */
const one = (sha, end, more) => ({
  ...item(end),
  sha,
  left: [{ name: 'e', items: ['e'], run: [], estimated: false, end, ...more }],
});

describe('what history says', () => {
  it('counts each commit with a result once, also of a trial', () => {
    const list = [
      one('a', 'held', { on: 'c' }),
      one('b', 'held', { on: 'c' }),
      one('d', 'held', { trial: true }),
      one('f', 'wrong'),
      one('g', 'unknown'),
      one('h', undefined),
    ];
    assert.deepEqual(countsOf(list, ['e']), { held: 2, tried: 3 });
    assert.deepEqual(countsOf(list, ['changed']), { held: 0, tried: 0 });
    assert.deepEqual(tallyOf(list), { held: 2, tried: 3 });
  });

  it('is kept with each left-out check, also one without an estimate', () => {
    const list = steps({ run: 'after-landing' });
    const proof = { held: 3, tried: 4 };
    const { left } = choose(list, [facts(), facts({ proof }), facts()], {
      proposals: new Map(),
    });
    assert.deepEqual(left[0].proof, proof);
  });

  it('counts choices with a result, and no trial', () => {
    const list = [
      item('held'),
      item('wrong'),
      item('unknown'),
      item(undefined),
      item('held', false),
      {
        ...item('held'),
        left: [{ ...item('wrong').left[0], trial: true }],
      },
    ];
    assert.deepEqual(tallyOf(list), {
      held: 2,
      tried: 3,
    });
  });

  it('asks the reviewer only about checks that can be left out', () => {
    const note = planNote(steps(), [facts(), facts({ stopped: 2 }), facts()]);
    assert.match(String(note), /- e2e: npm run e2e .*stopped 2 changes/);
    assert.match(String(note), /matching test\/\*\.js/);
    assert.doesNotMatch(String(note), /npm run lint/);
    assert.equal(planNote(steps().slice(0, 1), [facts()]), undefined);
  });
});
