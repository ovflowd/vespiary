import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { globMatches, MAX_PATHS, validGlob } from '../check-step-globs.mjs';
import { matchSteps } from '../check-step-match.mjs';
import { stepsOf } from '../check-steps.mjs';

const list = stepsOf(
  {
    checks: [
      ['npm', 'run', 'lint'],
      ['npm', 'test'],
    ],
  },
  {
    providerOverrides: {
      checkSteps: {
        everything: ['src/__tests__/fixtures/**'],
        steps: [
          {
            name: 'unit',
            command: ['npm', 'test'],
            run: 'when-it-matters',
            when: ['src/**/*.mjs'],
            subset: ['node', '--test', '{files}'],
            tests: ['**/*.test.*'],
          },
        ],
      },
    },
  }
);

describe('check step patterns', () => {
  it('matches from the root, with * inside a name and ** for folders', () => {
    for (const [glob, path, expected] of /** @type {const} */ ([
      ['*.css', 'a.css', true],
      ['*.css', 'web/a.css', false],
      ['**/*.css', 'a.css', true],
      ['**/*.css', 'web/css/a.css', true],
      ['web/**', 'web/a/b', true],
      ['web/**', 'webs/a', false],
      ['a/**/b/**/c', 'a/b/x/b/c', true],
      ['**', '.github/workflows/ci.yml', true],
      ['*a*', 'a', true],
      ['ab*ba', 'aba', false],
      ['a*b*c', 'abxc', true],
      ['a*b*c', 'acxb', false],
    ])) {
      assert.equal(globMatches(glob, path), expected, `${glob} ${path}`);
    }
  });

  it('refuses what would match nothing or backtrack at length', () => {
    for (const glob of [
      '*a*b*',
      'a/**b',
      '*.{js,ts}',
      'a?',
      '!a',
      '/a',
      'a/',
      'a/../b',
      '**/*.[jt]s',
      'src/*.(js|mjs)',
    ]) {
      assert.equal(validGlob(glob), false, glob);
    }
    for (const glob of ['**/*.test.*', 'app/[id]/*', '.github/**']) {
      assert.equal(validGlob(glob), true, glob);
    }
  });

  it('tells which steps a change calls for and which files are tests', async () => {
    const found = await matchSteps(list, [
      'src/a.mjs',
      'src/b.test.mjs',
      'README.md',
    ]);

    assert.deepEqual(found, {
      all: false,
      steps: [
        { when: false, tests: [] },
        { when: true, tests: ['src/b.test.mjs'] },
      ],
    });
  });

  it('names no tests for a change where everything runs', async () => {
    const shared = await matchSteps(list, [
      'src/__tests__/fixtures/x.mjs',
      'src/b.test.mjs',
    ]);

    assert.deepEqual(shared, {
      all: true,
      steps: [
        { when: true, tests: [] },
        { when: true, tests: [] },
      ],
    });
  });

  it('takes a plain folder name for its files, but not as tests', async () => {
    const step = { when: ['packages/*/src'], tests: ['test'] };

    const found = await matchSteps(
      /** @type {any} */ ({ everything: ['shared'], steps: [step] }),
      ['packages/a/src/x.js', 'test/helper.js']
    );
    const shared = await matchSteps(
      /** @type {any} */ ({ everything: ['shared'], steps: [step] }),
      ['shared/a.js']
    );

    assert.deepEqual(found, {
      all: false,
      steps: [{ when: true, tests: [] }],
    });
    assert.equal(shared.all, true);
  });

  it('runs everything when it cannot decide', async () => {
    const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `f${i}`);
    const tooMany = await matchSteps(list, many);
    const tooSlow = await matchSteps(list, ['a'], { timeoutMs: 0 });
    for (const found of [tooMany, tooSlow]) {
      assert.equal(found.all, true);
      assert.ok(found.reason);
      assert.deepEqual(
        found.steps.map(step => step.when),
        [true, true]
      );
    }
  });
});
