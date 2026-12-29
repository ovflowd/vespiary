/** @import {Rule} from '../check-selection.mjs' */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  plan,
  selection,
  parseRules,
  ruleDigest,
  checkSelection,
} from '../check-selection.mjs';
import { snapshot } from '../check-snapshot.mjs';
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
  assert.notEqual(original, ruleDigest(adapter, checks, '2'));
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

for (const scenario of /** @type {const} */ ([
  'relative import',
  'pinned wildcard alias',
  'pinned exact alias',
  'nested package alias',
  'unsupported conditional alias',
  'missing manifest',
])) {
  it(`reads candidate aliases from Git blobs for ${scenario}`, async () => {
    const changed = 'src/next/errors.mjs';
    const sources = new Map([
      [changed, ''],
      ['src/direct.test.mjs', "import './next/errors.mjs';"],
      ['.storybook/preview.mjs', ''],
      ['web/js/components/__tests__/demo.stories.mjs', ''],
    ]);
    if (scenario !== 'relative import') {
      sources.set('src/feature/alias.test.mjs', "import '#core/errors.mjs';");
    }
    const root = './src/next/';
    if (scenario === 'pinned wildcard alias') {
      sources.set(
        'package.json',
        JSON.stringify({ imports: { '#core/*': `${root}*` } })
      );
    }
    if (scenario === 'pinned exact alias') {
      sources.set(
        'package.json',
        JSON.stringify({ imports: { '#core/errors.mjs': `${root}errors.mjs` } })
      );
    }
    if (scenario === 'nested package alias') {
      sources.set(
        'package.json',
        JSON.stringify({ imports: { '#core/*': './src/core/*' } })
      );
      sources.set(
        'src/feature/package.json',
        JSON.stringify({ imports: { '#core/*': './next/*' } })
      );
      sources.set('src/feature/next/errors.mjs', '');
      sources.set('src/feature/local.test.mjs', "import './next/errors.mjs';");
    }
    if (scenario === 'unsupported conditional alias') {
      sources.set(
        'package.json',
        JSON.stringify({ imports: { '#core/*': { default: `${root}*` } } })
      );
    }
    const pinned =
      scenario === 'nested package alias'
        ? 'src/feature/next/errors.mjs'
        : changed;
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
    if (
      scenario === 'missing manifest' ||
      scenario === 'unsupported conditional alias'
    ) {
      assert.equal(selected.mode, 'full');
    } else {
      assert.equal(selected.mode, 'selected');
      const aliases = {
        'relative import': ['src/direct.test.mjs'],
        'pinned wildcard alias': [
          'src/direct.test.mjs',
          'src/feature/alias.test.mjs',
        ],
        'pinned exact alias': [
          'src/direct.test.mjs',
          'src/feature/alias.test.mjs',
        ],
        'nested package alias': [
          'src/feature/alias.test.mjs',
          'src/feature/local.test.mjs',
        ],
      };
      const tests = aliases[scenario];
      assert.deepEqual(shadow.rules[0].files, tests);
    }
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
