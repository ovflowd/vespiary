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
import { requirements } from '../completion-gate.mjs';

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
    'missing relative module',
    { 'src/indirect.test.mjs': "import './gone.mjs';" },
    null,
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
        worktreeEnv: () => ({}),
      })
    );
    const ref = scenario === 'raw commit' ? baseCommit : baseRef;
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
      remote: false,
    });
    const checkoutBase = await resolveBase(context, root, {
      baseRef: ref,
      remote: false,
    });
    assert.equal(checkoutBase, baseCommit);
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
