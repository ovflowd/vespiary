/** @import {Rule} from '../check-selection.mjs' */
/** @import {ExecJob, WorkspaceContext, Workspace} from '../types.d.ts' */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { git } from '#test/executor.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { resolveBase } from '../branches.mjs';
import {
  plan,
  selection,
  parseRules,
  ruleDigest,
  checkSelection,
} from '../check-selection.mjs';
import { readShadow, snapshot } from '../check-snapshot.mjs';
import { planAside } from '../check-workers.mjs';
import { requirements } from '../completion-gate.mjs';
import { affected } from '../node-es-modules.mjs';

const checks = [
  { name: 'unit', command: ['test'], subset: ['{files}'], max: 4 },
  { name: 'lint', command: ['lint'] },
];
/** @type {Rule} */
const rule = {
  kind: 'docs',
  match: ['**'],
  except: ['ignored/**'],
  selects: ['unit'],
  by: 'person:a',
  why: 'reads docs',
  narrow: { files: '{changed}' },
};
const names = ['-a', 'a b', 'a\nb'];
const input = {
  base: 'a'.repeat(40),
  target: 'b'.repeat(40),
  paths: names,
  files: names,
  landed: [],
  special: false,
  rules: [rule],
  checks,
};
const digest = ruleDigest(rule, checks);
const trusted = new Set([digest]);
it('unions deterministic subsets as safe path arguments, leaving actual checks intact', async () => {
  const a = await plan(input);
  const b = await plan({ ...input, paths: names.toReversed() });
  assert.deepEqual(a, b);
  assert.equal(selection(a, new Set()).mode, 'full');
  const result = selection(a, trusted, checks);
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.selected, [
    { name: 'unit', files: ['./-a', './a\nb', './a b'] },
  ]);
  const commands = checks.map(c => c.command);
  const gate = requirements(
    /** @type {any} */ ({
      state: {
        job: {
          mode: 'rw',
          kind: 'agent',
          project: { providerOverrides: { checkSelection: { checks } } },
        },
      },
    }),
    /** @type {any} */ ({}),
    /** @type {any} */ ({ mergeQueue: { checks: commands } })
  );
  assert.deepEqual(gate.commands, commands);
});
for (const path of [
  'ignored/a',
  'package.json',
  'yarn.lock',
  'src/__tests__/fixtures/a',
  'test/setup.js',
  'vitest.config.ts',
  '.github/workflows/test.yml',
  'scripts/check.sh',
  '.vespiary/checks.yaml',
  '.gitmodules',
  '.nycrc',
  '../a',
]) {
  it(`falls back for ${path}`, async () => {
    const p = await plan({ ...input, paths: [...names, path] });
    assert.equal(selection(p, trusted, checks).mode, 'full');
  });
}
it('requires known bases, regular files, bounded subsets and data only', async () => {
  for (const patch of [
    { base: '' },
    { special: true },
    { checks: [{ ...checks[0], max: 1 }] },
  ]) {
    const p = await plan({ ...input, ...patch });
    assert.equal(
      selection(p, new Set(p.rules.map(r => r.digest)), patch.checks ?? checks)
        .mode,
      'full'
    );
  }
  assert.throws(() => parseRules('rules: [{command: [evil]}]'));
  assert.equal(checkSelection.safeParse({ checks }).success, true);
  assert.equal(
    checkSelection.safeParse({ checks: [{ ...checks[0], max: 0 }] }).success,
    false
  );
});
/** @type {Rule} */
const adapter = { ...rule, narrow: { adapter: 'node-es-modules' } };
it('binds trust to the whole rule, selected declaration and adapter version', () => {
  const original = ruleDigest(adapter, checks);
  assert.notEqual(
    original,
    ruleDigest({ ...adapter, guards: ['numbering'] }, checks)
  );
  assert.notEqual(
    original,
    ruleDigest(adapter, [{ ...checks[0], command: ['other'] }])
  );
  assert.notEqual(original, ruleDigest(adapter, checks, '1'));
});
it('returns full on a failed, slow or empty adapter', async () => {
  for (const run of [
    async () => [],
    async () => {
      throw new Error('failed');
    },
    async () => {
      await delay(30);
      return ['a b'];
    },
  ]) {
    const p = await plan({ ...input, rules: [adapter] }, run, 5);
    assert.equal(
      selection(p, new Set([ruleDigest(adapter, checks)]), checks).mode,
      'full'
    );
  }
});
it('checks migration guards against landed paths even without trust', async () => {
  const p = await plan({
    ...input,
    paths: ['a/02.sql', 'b/02.sql'],
    landed: ['a/02.sql', 'a/03.sql'],
    rules: [
      { ...rule, guards: ['numbering', 'one-directory', 'no-edit-of-landed'] },
    ],
  });
  assert.deepEqual(p.guards.toSorted(), [
    'no-edit-of-landed',
    'numbering',
    'one-directory',
  ]);
  assert.equal(selection(p, trusted, checks).mode, 'full');
});
it('only reads the target rule blob, even when the candidate replaces it', async () => {
  /** @type {string[][]} */
  const calls = [];
  const run = async (/** @type {string[]} */ args) => {
    calls.push(args);
    if (args[0] === 'ls-tree') {
      return `100644 blob ${input.base}\t.vespiary/checks.yaml\0`;
    }
    if (args[0] === 'cat-file') {
      return JSON.stringify({ rules: [rule] });
    }
    return '';
  };
  const data = await snapshot(run, input, checks);
  assert.equal(data.rules[0].digest, digest);
  assert.deepEqual(calls[0], ['ls-tree', '-r', '-z', input.target]);
  assert.deepEqual(calls[1], ['cat-file', 'blob', input.base]);
});

it('unions matching rules and expands the template without splitting file arguments', async () => {
  const both = [
    rule,
    {
      ...rule,
      kind: 'other',
      selects: ['unit', 'lint'],
      narrow: { files: ['tests/**'] },
    },
  ];
  const list = [...names, 'tests/b'];
  const shadow = await plan({ ...input, rules: both, files: list });
  const result = selection(
    shadow,
    new Set(shadow.rules.map(r => r.digest)),
    checks
  );
  assert.deepEqual(result.selected, [
    { name: 'unit', files: ['./-a', './a\nb', './a b', './tests/b'] },
    { name: 'lint' },
  ]);
  assert.deepEqual(result.leftOut, []);
});

const changedModule = 'src/next/errors.mjs';
const directTest = 'src/direct.test.mjs';
const aliasTest = 'src/feature/alias.test.mjs';
const nestedModule = 'src/feature/next/errors.mjs';
const nestedTest = 'src/feature/local.test.mjs';
const aliasSource = "import '#core/errors.mjs';";
const jsBridge = "export * from './next/errors.mjs';";

for (const [
  scenario,
  extra,
  expected,
  pinned = changedModule,
] of /** @type {const} */ ([
  ['relative import', {}, [directTest]],
  [
    'pinned wildcard alias',
    {
      [aliasTest]: aliasSource,
      'package.json': JSON.stringify({
        imports: { '#core/*': './src/next/*' },
      }),
    },
    [directTest, aliasTest],
  ],
  [
    'pinned exact alias',
    {
      [aliasTest]: aliasSource,
      'package.json': JSON.stringify({
        imports: { '#core/errors.mjs': './src/next/errors.mjs' },
      }),
    },
    [directTest, aliasTest],
  ],
  [
    'nested package alias',
    {
      [aliasTest]: aliasSource,
      'package.json': JSON.stringify({
        imports: { '#core/*': './src/core/*' },
      }),
      'src/feature/package.json': JSON.stringify({
        imports: { '#core/*': './next/*' },
      }),
      [nestedModule]: '',
      [nestedTest]: "import './next/errors.mjs';",
    },
    [aliasTest, nestedTest],
    nestedModule,
  ],
  [
    'unsupported conditional alias',
    {
      [aliasTest]: aliasSource,
      'package.json': JSON.stringify({
        imports: { '#core/*': { default: './src/next/*' } },
      }),
    },
    null,
  ],
  ['missing manifest', { [aliasTest]: aliasSource }, null],
  [
    'relative .js re-export',
    {
      'package.json': '{"type":"module"}',
      'src/indirect.test.mjs': "import './bridge.js';",
      'src/bridge.js': jsBridge,
    },
    null,
  ],
  [
    'aliased .js re-export',
    {
      'package.json': JSON.stringify({
        type: 'module',
        imports: { '#bridge': './src/bridge.js' },
      }),
      'src/indirect.test.mjs': "import '#bridge';",
      'src/bridge.js': jsBridge,
    },
    null,
  ],
  [
    'relative .cjs bridge',
    {
      'src/indirect.test.mjs': "import './bridge.cjs';",
      'src/bridge.cjs': "module.exports = require('./next/errors.mjs');",
    },
    null,
  ],
  [
    'data files',
    {
      'package.json': '{"imports":{"#data/*":"./src/data/*"}}',
      'src/data.test.mjs':
        "import '#data/list.json' with { type: 'json' }; import './a.css'; import './page.html?raw';",
    },
    [directTest],
  ],
  [
    'missing aliased module',
    {
      'package.json': '{"imports":{"#core/*":"./src/core/*"}}',
      [aliasTest]: aliasSource,
    },
    null,
  ],
  [
    'missing relative module',
    { 'src/indirect.test.mjs': "import './gone.mjs';" },
    null,
  ],
  [
    'package self-reference',
    {
      'package.json': JSON.stringify({
        name: 'example-package',
        exports: { './errors': './src/next/errors.mjs' },
      }),
      'src/indirect.test.mjs': "import 'example-package/errors';",
    },
    null,
  ],
  [
    'scoped workspace package',
    {
      'package.json': '{}',
      'packages/errors/package.json': '{"name":"@example/errors"}',
      'src/indirect.test.mjs': "import '@example/errors';",
    },
    null,
  ],
  [
    'renamed local package',
    {
      'package.json': '{"devDependencies":{"local":"file:./src/next"}}',
      'src/indirect.test.mjs': "import 'local/errors.mjs';",
    },
    null,
  ],
  [
    'installed package beside an unreadable manifest',
    {
      'package.json': '{"name":"example","dependencies":{"zod":"^4.0.0"}}',
      'src/broken/package.json': '{',
      'src/other.test.mjs': "import 'zod';",
    },
    [directTest],
  ],
  [
    'absolute module address',
    { 'src/indirect.test.mjs': "import 'file:///srv/app/errors.mjs';" },
    null,
  ],
  [
    'computed import from another folder',
    {
      'web/js/computed.test.mjs':
        "const dir = '../../src/next'; await import(`${dir}/errors.mjs`);",
      'src/other.test.mjs': '',
    },
    [directTest, 'web/js/computed.test.mjs'],
  ],
  [
    'worker, resolved path and require',
    {
      'package.json': JSON.stringify({
        imports: { '#core/*': './src/next/*' },
      }),
      'src/worker.test.mjs': "import './start.mjs';",
      'src/start.mjs':
        "new Worker(new URL('./next/errors.mjs', import.meta.url));",
      'src/resolved.test.mjs': "fork(import.meta.resolve('#core/errors.mjs'));",
      'src/required.test.mjs': "require('./next/errors.mjs');",
      'src/data.test.mjs':
        "readFileSync(new URL('./a.json', import.meta.url));",
    },
    [
      directTest,
      'src/required.test.mjs',
      'src/resolved.test.mjs',
      'src/worker.test.mjs',
    ],
  ],
  [
    'tests that name a module or find files themselves',
    {
      'src/comment.test.mjs': '// ./next/errors.mjs',
      'src/finds.test.mjs': 'readdirSync(import.meta.dirname);',
      'src/other.test.mjs': "spawn(node, ['src/other.mjs']);",
      'src/starts.test.mjs': "spawn(node, ['src/start.mjs']);",
      'src/start.mjs': "import './next/errors.mjs';",
    },
    [directTest, 'src/finds.test.mjs', 'src/starts.test.mjs'],
  ],
  [
    'mocks and require by alias or package name',
    {
      'package.json': JSON.stringify({
        name: 'example',
        imports: { '#errors': './src/next/errors.mjs' },
      }),
      'src/aliased.test.mjs': "mock.module('#errors');",
      'src/installed.test.mjs': "require('zod');",
      'src/own.test.mjs': "require('example/errors');",
    },
    ['src/aliased.test.mjs', directTest, 'src/own.test.mjs'],
  ],
  [
    'require of a CommonJS file',
    { 'src/indirect.test.mjs': "require('./bridge.cjs');" },
    [directTest, 'src/indirect.test.mjs'],
  ],
])) {
  it(`reads candidate imports from Git blobs for ${scenario}`, async () => {
    const sources = new Map([
      [changedModule, ''],
      [directTest, "import './next/errors.mjs';"],
      ['.storybook/preview.mjs', ''],
      ['web/js/components/__tests__/demo.stories.mjs', ''],
      ...Object.entries(extra),
    ]);
    const ids = new Map(
      [...sources].map(([p, source], i) => [
        (i + 1).toString(16).padStart(40, '0'),
        { p, source },
      ])
    );
    const listing = [...ids]
      .map(([id, { p }]) => `100644 blob ${id}\t${p}\0`)
      .join('');
    const run = async (
      /** @type {string[]} */ args,
      /** @type {string} */ request = ''
    ) => {
      if (args[0] === 'ls-tree') {
        return `${listing}100644 blob ${ruleBlob}\t.vespiary/checks.yaml\0`;
      }
      if (args[0] === 'diff') {
        return `:100644 100644 a b M\0${pinned}\0`;
      }
      if (args[1] === 'blob') {
        assert.equal(args[2], ruleBlob);
        return JSON.stringify({ rules: [adapter] });
      }
      return request
        .trim()
        .split('\n')
        .map(id => {
          const entry = ids.get(id);
          assert.ok(entry);
          return `${id} blob ${entry.source.length}\n${entry.source}\n`;
        })
        .join('');
    };
    const ruleBlob = input.target;
    const shadow = await snapshot(run, input, checks, 'c'.repeat(40));
    const selected = selection(
      shadow,
      new Set([shadow.rules[0].digest]),
      checks
    );
    assert.equal(selected.mode, expected ? 'selected' : 'full');
    assert.deepEqual(shadow.rules[0].files, expected ?? undefined);
  });
}

for (const [scenario, dirty] of [
  ['unsaved delete', ':100644 000000 a b D\0tests/one.test.mjs\0'],
  ['unsaved add', ':000000 100644 a b A\0tests/new.test.mjs\0'],
  ['unsaved import change', ':100644 100644 a b M\0src/a.mjs\0'],
]) {
  it(`requires a saved candidate for ${scenario}`, async () => {
    /** @type {string[]} */
    const calls = [];
    const run = async (/** @type {string[]} */ args) => {
      calls.push(args[0]);
      if (args[0] === 'ls-tree') {
        return `100644 blob ${input.target}\t.vespiary/checks.yaml\x00100644 blob ${input.base}\ttests/one.test.mjs\0`;
      }
      if (args[0] === 'diff') {
        return dirty;
      }
      return JSON.stringify({
        rules: [
          scenario === 'unsaved import change'
            ? adapter
            : { ...rule, narrow: { files: ['tests/**'] } },
        ],
      });
    };
    const shadow = await snapshot(run, input, checks);
    assert.deepEqual(calls, ['ls-tree', 'cat-file']);
    assert.equal(shadow.reason, 'candidate snapshot unavailable');
    assert.equal(shadow.rules[0].files, undefined);
    assert.equal(
      selection(shadow, new Set([shadow.rules[0].digest]), checks).mode,
      'full'
    );
  });
}

for (const mode of ['120000', '160000']) {
  it(`rejects changed Git mode ${mode} on either side of the diff`, async () => {
    for (const sides of [`${mode} 100644`, `100644 ${mode}`]) {
      const run = async (/** @type {string[]} */ args) => {
        if (args[0] === 'ls-tree') {
          return `100644 blob ${input.target}\t.vespiary/checks.yaml\x00100644 blob ${input.base}\ta b\0`;
        }
        if (args[0] === 'diff') {
          return `:${sides} a b T\0a b\0`;
        }
        return JSON.stringify({ rules: [rule] });
      };
      const shadow = await snapshot(run, input, checks, 'c'.repeat(40));
      assert.equal(selection(shadow, trusted, checks).mode, 'full');
    }
  });
}

const demo = 'packages/demo';
const testFile = `${demo}/test/one.test.mjs`;
for (const [scenario, baseRef, directory, expected] of /** @type {const} */ ([
  ['implicit symbolic HEAD', null, '', [`./${testFile}`]],
  ['explicit HEAD', 'HEAD', '', [`./${testFile}`]],
  ['short branch in packages/demo', 'main', demo, ['./test/one.test.mjs']],
  ['full local branch ref', 'refs/heads/main', demo, ['./test/one.test.mjs']],
  ['branch with a plus', 'release+hotfix', demo, ['./test/one.test.mjs']],
  [
    'full ref with a plus',
    'refs/heads/release+hotfix',
    demo,
    ['./test/one.test.mjs'],
  ],
  [
    'remote branch with a plus',
    'release+hotfix',
    demo,
    ['./test/one.test.mjs'],
  ],
  [
    'remote branch by its tracking name',
    'origin/release+hotfix',
    demo,
    ['./test/one.test.mjs'],
  ],
  ['full tag ref', 'refs/tags/release', demo, null],
  ['revision below a branch', 'release+hotfix~0', demo, null],
  ['sibling packages/demo-other', 'main', 'packages/demo-other', null],
  ['detached HEAD', null, demo, null],
  ['tag only', 'release', demo, null],
  ['raw commit', null, demo, null],
  ['job branch as target', 'main', demo, null],
  ['full ref to the job branch', 'refs/heads/main', demo, null],
])) {
  it(`previews local check rules for ${scenario}`, async () => {
    await using repo = await tempDirectory('check-snapshot-');
    const root = repo.path;
    git(root, ['init', '-q', '-b', 'main']);
    await mkdir(join(root, '.vespiary'));
    await mkdir(join(root, demo, 'test'), { recursive: true });
    await mkdir(join(root, 'packages/demo-other'));
    await writeFile(join(root, 'packages/demo-other/README.md'), '# other');
    await writeFile(
      join(root, '.vespiary/checks.yaml'),
      JSON.stringify({
        rules: [{ ...rule, match: [`${demo}/test/*.test.mjs`] }],
      })
    );
    await writeFile(join(root, testFile), '// base');
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'base']);
    const baseCommit = git(root, ['rev-parse', 'HEAD']);
    git(root, ['tag', 'release']);
    git(root, ['branch', 'release+hotfix']);
    git(root, ['switch', '-qc', 'work']);
    await writeFile(join(root, testFile), '// change');
    git(root, ['commit', '-qam', 'candidate']);
    const head = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', 'main']);
    if (scenario === 'detached HEAD') {
      git(root, ['switch', '-q', '--detach', baseCommit]);
    }

    /** @param {string[]} args - Read-only Git probe
     * @returns {Promise<string|null>} Git output, if the probe succeeded */
    const probe = async args => {
      try {
        return git(root, args);
      } catch {
        return null;
      }
    };
    const context = /** @type {WorkspaceContext} */ (
      /** @type {unknown} */ ({
        run: async (/** @type {string[]} */ args) => git(root, args),
        probe,
        at: () => ({ cwd: root, env: {} }),
        tips: new Map([
          [root, new Map([['refs/remotes/origin/release+hotfix', baseCommit]])],
        ]),
        worktreeEnv: () => ({}),
      })
    );
    const ref = scenario === 'raw commit' ? baseCommit : baseRef;
    const remote = scenario.startsWith('remote');
    const checkout = await resolveBase(context, root, { baseRef: ref, remote });
    assert.equal(checkout.baseCommit, baseCommit);
    const job = /** @type {ExecJob} */ ({ baseRef: ref });
    const ownBranchTarget =
      scenario === 'job branch as target' ||
      scenario === 'full ref to the job branch';
    const workspace = /** @type {Workspace} */ ({
      baseCommit,
      root,
      cwd: join(root, directory),
      repoDir: root,
      branch: ownBranchTarget ? 'main' : 'work',
      remote,
      checkedOutBase: checkout.checkedOutBase,
    });
    const shadow = await readShadow(context, workspace, job, { checks, head });
    const selected = selection(
      shadow,
      new Set(shadow.rules.map(r => r.digest)),
      checks
    );
    if (expected) {
      assert.equal(shadow.target, baseCommit);
      assert.deepEqual(shadow.paths, [testFile]);
      assert.deepEqual(shadow.rules[0].files, [testFile]);
      assert.deepEqual(selected.selected, [{ name: 'unit', files: expected }]);
    } else {
      assert.equal(selected.mode, 'full');
      if (scenario !== 'sibling packages/demo-other') {
        assert.equal(shadow.reason, 'unknown target');
      }
    }
  });
}

it('counts what a rule leaves out in projects without Node tests', async () => {
  const features = ['features/a.feature', 'features/b.feature'];
  const shadow = await plan({
    ...input,
    paths: [features[0]],
    files: [...features, 'features/steps/a.py', 'README'],
  });
  assert.equal(shadow.rules[0].omittedTests, 1);
});

it('reads sources made to slow it down', () => {
  const files = Array.from({ length: 500 }, (_, i) => `src/${i}/x/index.mjs`);
  const tree = new Map([
    [changedModule, ''],
    [directTest, "import './next/errors.mjs';"],
    ['.storybook/preview.mjs', ''],
    ['web/js/components/__tests__/demo.stories.mjs', ''],
    ['src/long.test.mjs', `const a = '${'/** '.repeat(500_000)}';`],
    ['src/many.test.mjs', "f('x/index.mjs');".repeat(100_000)],
    ...files.map(file => /** @type {const} */ ([file, ''])),
  ]);
  const selected = affected([changedModule], tree);
  assert.deepEqual(selected?.test, [directTest]);
});

it('gives up on a tree made to fill the memory', () => {
  const files = Array.from({ length: 1100 }, (_, i) => `src/${i}.test.mjs`);
  const text = files.map(file => `f('${file}');`).join('');
  const tree = new Map([
    [changedModule, ''],
    ['.storybook/preview.mjs', ''],
    ['web/js/components/__tests__/demo.stories.mjs', ''],
    ...files.map(file => /** @type {const} */ ([file, text])),
  ]);
  assert.throws(() => affected([changedModule], tree), /Too many names/);
});

/** @param {string} match - Pattern
 * @returns {Rule[]} The one rule with it */
const withMatch = match =>
  parseRules(JSON.stringify({ rules: [{ ...rule, match: [match] }] }));

it('refuses patterns whose matching takes time out of all proportion', () => {
  for (const match of ['*a*a*b', 'src/***', 'src/*a*a*/b']) {
    assert.throws(() => withMatch(match), match);
  }
  for (const match of ['src/**/*.mjs', '*a*', '*.test.*/**/*_*.js']) {
    assert.equal(withMatch(match).length, 1);
  }
});

/**
 * Git for a target with one rule and a change of one module.
 *
 * @param {number} count - Changed files
 * @param {Promise<string>} [modules] - Text of the modules
 * @returns {Parameters<typeof snapshot>[0]} Its answers
 */
const oneRule =
  (count, modules = Promise.resolve('')) =>
  async args => {
    if (args[0] === 'ls-tree') {
      return `100644 blob ${input.base}\t.vespiary/checks.yaml\x00100644 blob ${input.base}\tsrc/a.mjs\0`;
    }
    if (args[0] === 'diff') {
      return Array.from(
        { length: count },
        (_, i) => `:100644 100644 a b M\0src/${i}.mjs\0`
      ).join('');
    }
    if (args[1] === '--batch') {
      return modules;
    }
    const narrow = { adapter: 'node-es-modules' };
    return JSON.stringify({ rules: [{ ...rule, narrow }] });
  };

it('matches no list of changed files that is too long', async () => {
  const { base } = input;
  const most = await snapshot(oneRule(4096), input, checks, base);
  assert.equal(most.paths.length, 4096);
  const more = await snapshot(oneRule(4097), input, checks, base);
  assert.equal(more.reason, 'too many changed files');
  assert.deepEqual(more.rules, []);
});

it('gives up on rules without an answer in time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {PromiseWithResolvers<void>} */
  const reading = Promise.withResolvers();
  /** @type {Promise<string>} */
  const never = new Promise(() => {});
  const run = oneRule(1, never);
  const shadow = snapshot(
    (args, text) => {
      if (args[1] === '--batch') {
        reading.resolve();
      }
      return run(args, text);
    },
    input,
    checks,
    input.base
  );
  await reading.promise;
  t.mock.timers.tick(45_000);
  await assert.rejects(shadow, /gave no answer/);
});

it('gets every answer while the daemon is busy', async () => {
  // Then the answer of a worker and its end can arrive together.
  const busy = setInterval(() => {
    const end = performance.now() + 25;
    let now = 0;
    while (now < end) {
      now = performance.now();
    }
  }, 1);
  try {
    const answers = await Promise.all(
      Array.from({ length: 16 }, () => planAside(input, async () => []))
    );
    assert.ok(answers.every(answer => answer.rules.length === 1));
  } finally {
    clearInterval(busy);
  }
});
