import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'es-module-lexer/minimal';

// The full suite can take close to an hour on a small job node.
export const SUITE_TIMEOUT_MINUTES = 90;

/** Searches the whole tree for installs from the npm registry. */
const GUARD = '.github/__tests__/workflows.test.mjs';

/** Tests that read every module below a folder, which no import shows.
 * @type {Record<string,string[]>} */
const SCANS = {
  src: [
    GUARD,
    'src/core/__tests__/events.test.mjs',
    'web/js/pages/logs/__tests__/rows.test.mjs',
  ],
  web: [
    GUARD,
    'web/js/__tests__/model-select.test.mjs',
    'web/js/__tests__/native-title.test.mjs',
    'web/js/components/__tests__/stories.test.mjs',
  ],
};

/**
 * Files that no import shows. Their readers are the modules that name them,
 * the importers of those, and the tests of the folder. Other files run all.
 *
 * @type {{files:RegExp,names:(path:string)=>RegExp,tests:string[],stories?:true}[]}
 */
const ASSETS = [
  {
    files: /^\.changeset\/[\w-]+\.md$/,
    /** @returns {RegExp} Readers of changeset files */
    names: () => /\.changeset\b/,
    tests: ['scripts/__tests__/changesets.test.mjs'],
  },
  {
    files:
      /^(docs\/[\w./-]+\.(md|json|png|svg)|(README|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|CHANGELOG)\.md)$/,
    /**
     * The file, or its folder when a test builds the name.
     * @param {string} path - Changed file
     * @returns {RegExp}
     * Pattern matching the file's basename and its qualifying directory.
     */
    names: path =>
      new RegExp(
        [basename(path), dirname(path).includes('/') ? `${dirname(path)}/` : '']
          .filter(Boolean)
          .map(literal)
          .join('|')
      ),
    // These walk the folder of documents, which names no file.
    tests: ['docs/', 'scripts/__tests__/'],
  },
  {
    files: /^web\/css\/[\w./-]+\.css$/,
    /**
     * What a reader of any such file says.
     *
     * @returns {RegExp} Pattern for stylesheet references in a test.
     */
    names: () => /\.css\b|['"`/]css\b/,
    tests: ['web/__tests__/'],
    stories: true,
  },
  {
    files: /^\.github\/[\w./-]+\.(yml|yaml|md)$/,
    /**
     * What a reader of any such file says.
     *
     * @returns {RegExp} Pattern for tests that inspect workflow files.
     */
    names: () => /\.github\b|workflows/,
    tests: ['.github/'],
  },
  {
    files: /^(src|web)\/[\w./-]+\.d\.ts$/,
    /**
     * @param {string} path - Changed file
     * @returns {RegExp} Pattern matching the literal policy filename.
     */
    names: path => new RegExp(literal(basename(path))),
    tests: [],
  },
];

/**
 * @param {string} text - Text to match as it is
 * @returns {string} Text escaped for use inside a regular expression.
 */
const literal = text => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} path - Repository-relative file
 * @returns {{ files: RegExp;
 * names: (path: string) => RegExp;
 * tests: string[];
 * stories?: true;
 * } | undefined} The first matching asset entry, or undefined for source files.
 */
const assetOf = path => ASSETS.find(({ files }) => files.test(path));

/** Comments and web addresses name files without reading them. */
const MENTIONS =
  /^[ \t]*(\/\/|\/\*\*|\*).*$|\/\*\*.*?\*\/|https?:\/\/[^\s'"`]+/gm;

/**
 * @param {string} path - Changed module
 * @returns {string[]}
 * Discovery patterns for the top-level directory, possibly empty.
 */
const scansOf = path => SCANS[path.split('/')[0] ?? ''] ?? [];

/**
 * @param {string[]} args - Read history from the checkout backing a review export.
 * @returns {string} Git's UTF-8 stdout.
 */
export function git(...args) {
  return execFileSync('git', args, {
    cwd: process.env.VESPIARY_GATE_REPO || process.cwd(),
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Include staged, unstaged and newly created files.
 *
 * @param {string} [base] - Shared commit
 * @returns {string[]}
 * Repository-relative paths from the working tree and index.
 */
export function changes(base = comparisonBase()) {
  const tracked = git('diff', '--name-only', '--no-renames', '-z', base, '--');
  const added = git('ls-files', '--others', '--exclude-standard', '-z');
  return (tracked + added).split('\0').filter(Boolean);
}

/** Changes on the target after this branch left it are not this branch's.
 * @returns {string} Commit shared by the change and its target */
export function comparisonBase() {
  // On the 0.2.0 branch. Drop its ref before it merges to main.
  const remotes = ['refs/remotes/origin/0.2.0', 'refs/remotes/origin/main'];
  const known = git('for-each-ref', '--format=%(refname)', ...remotes).split(
    '\n'
  );
  const ref =
    process.env.VESPIARY_TEST_BASE ||
    (remotes.find(remote => known.includes(remote)) ?? 'refs/heads/main');
  try {
    const tip = git(
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`
    );
    // Include the pending target parent when checking an uncommitted merge.
    const root = process.env.VESPIARY_GATE_REPO || process.cwd();
    const mergeHead = resolve(
      root,
      git('rev-parse', '--git-path', 'MERGE_HEAD').trim()
    );
    const parents = existsSync(mergeHead) ? ['HEAD', 'MERGE_HEAD'] : ['HEAD'];
    return git('merge-base', tip.trim(), ...parents).trim();
  } catch (cause) {
    throw new Error(
      `Cannot find a comparison base with ${ref}. Make ${remotes.join(' or ')} and its history available or set VESPIARY_TEST_BASE to a target ref or commit with shared history.`,
      { cause }
    );
  }
}

/**
 * @param {string} path - Absolute or native path
 * @returns {string} A path relative to the checkout, using forward slashes.
 */
const local = path => relative(process.cwd(), path).split(sep).join('/');

/**
 * @param {Set<string>} modules - Pending and visited modules
 * @param {Map<string,string[]>} parents - Reverse import graph
 * @param {Set<string>} changed - Seeds for the traversal
 * @param {string[]} paths - Changed modules
 * @returns {boolean} Whether dependency traversal can safely continue.
 */
function connect(modules, parents, changed, paths) {
  for (const file of modules) {
    const source = readFileSync(file, 'utf8');
    const [imports] = parse(source, file);
    for (const { n, d } of imports) {
      if (d === -2) {
        continue;
      }
      if (!n) {
        // Computed test imports cannot rule out a dependency. The Markdown
        // loader only computes vendor grammar URLs (vendor edits run in full).
        if (file === 'web/js/components/markdown/highlight.mjs') {
          continue;
        }
        if (!/\.(test|stories)\.mjs$/.test(file)) {
          return false;
        }
        if (
          paths.some(
            path =>
              !/\.(test|stories)\.mjs$/.test(path) &&
              path.split('/')[0] === file.split('/')[0]
          )
        ) {
          changed.add(file);
        }
        continue;
      }
      if (!n.startsWith('.') && !n.startsWith('#')) {
        continue;
      }
      const path = local(
        n.startsWith('#')
          ? fileURLToPath(import.meta.resolve(n))
          : resolve(dirname(file), n.split(/[?#]/)[0])
      );
      if (path.startsWith('../')) {
        return false;
      }
      if (!path.endsWith('.mjs')) {
        continue;
      }
      modules.add(path);
      const list = parents.get(path) ?? [];
      list.push(file);
      parents.set(path, list);
    }
  }
  return true;
}

/**
 * @param {Set<string>} changed - Changed files, to which importers are added
 * @param {Map<string,string[]>} parents - Reverse import graph
 */
function spread(changed, parents) {
  for (const file of changed) {
    for (const parent of parents.get(file) ?? []) {
      changed.add(parent);
    }
  }
}

/**
 * @param {string[]} assets - Changed files that no import shows
 * @param {Set<string>} modules - Every module of the graph
 * @param {string[]} tests - Every Node test
 * @returns {string[]}
 * Tests that may read the changed assets without importing them.
 */
function readers(assets, modules, tests) {
  const found = [];
  const sources = [...modules].map(file => [
    file,
    readFileSync(file, 'utf8').replaceAll(MENTIONS, ''),
  ]);
  for (const path of assets) {
    const asset = /** @type {NonNullable<ReturnType<typeof assetOf>>} */ (
      assetOf(path)
    );
    const names = asset.names(path);
    found.push(
      GUARD,
      ...tests.filter(file =>
        asset.tests.some(folder => file.startsWith(folder))
      ),
      ...sources
        .filter(([, source]) => names.test(source))
        .map(([file]) => file)
    );
  }
  return found;
}

/**
 * Walk from every runner entry point, then propagate changes back through
 * importers. A visited set in each direction handles circular imports.
 * @param {string[]} paths - Repository-relative changed files
 * @returns {{ test: string[]; 'test:storybook': string[]; } | null}
 * Affected files by runner, or null when selection would be unsafe.
 */
export function affected(paths) {
  const assets = paths.filter(assetOf);
  const inputs = paths.filter(path => !assetOf(path));
  if (
    !paths.length ||
    assets.some(path => !existsSync(path)) ||
    inputs.some(
      path =>
        !/^(src|web\/js)\/[\w./-]+\.mjs$/.test(path) ||
        /\/fixtures([./-]|$)|\/(setup|preview|config)\.|\.config\.mjs$/.test(
          path
        ) ||
        !existsSync(path)
    )
  ) {
    return null;
  }

  const tests = globSync(
    '{src,web,deploy,docs,scripts,.github}/**/*.test.mjs'
  ).map(local);
  const stories = globSync('web/js/components/__tests__/*.stories.mjs').map(
    local
  );
  const shared = globSync('.storybook/*.mjs').map(local);
  if ([tests, stories, shared].some(group => !group.length)) {
    return null;
  }
  const modules = new Set([...tests, ...stories, ...shared]);
  const changed = new Set([...inputs, ...inputs.flatMap(scansOf)]);
  /** @type {Map<string,string[]>} */
  const parents = new Map();
  if (!connect(modules, parents, changed, inputs)) {
    return null;
  }
  if (inputs.some(path => !modules.has(path))) {
    return null;
  }
  spread(changed, parents);
  if (shared.some(file => changed.has(file))) {
    return null;
  }
  // Stories run in a browser, which reads no file of the checkout but what
  // they import. Style sheets reach every one of them.
  const drawn = assets.some(path => assetOf(path)?.stories)
    ? stories
    : stories.filter(file => changed.has(file));
  for (const file of readers(assets, modules, tests)) {
    changed.add(file);
  }
  spread(changed, parents);
  return {
    test: tests.filter(file => changed.has(file)),
    'test:storybook': drawn,
  };
}

/**
 * Fall back to the original commands on missing history or graph errors.
 *
 * @returns {{ test: string[]; 'test:storybook': string[]; } | null}
 * Affected files by runner, or null to run both original commands.
 */
export function selection() {
  // The merge queue and anyone who wants the whole suite set this.
  if (process.env.VESPIARY_TEST_FULL) {
    return null;
  }
  try {
    return affected(changes());
  } catch {
    return null;
  }
}

/** How `package.json` starts the Node tests. */
const NODE_TEST = [
  '--test',
  '--experimental-test-module-mocks',
  // Under a CPU cap Node runs one file at a time, though a test mostly waits.
  '--test-concurrency=4',
  // As on CI: a hung test fails under its own name, not as a cut-off suite.
  '--test-timeout=180000',
  '--import',
  './src/__tests__/fixtures/machine.mjs',
];

/**
 * @param {string} step - Gate script
 * @param {ReturnType<typeof selection>} selected - Null runs the full suites
 * @returns {string[]}
 * Arguments to Node, or an empty list when the runner has no affected files.
 */
export function command(step, selected) {
  if (!selected || (step !== 'test' && step !== 'test:storybook')) {
    return ['--run', step];
  }
  const files = selected[step];
  if (!files.length) {
    return [];
  }
  return step === 'test'
    ? [...NODE_TEST, ...files]
    : [
        '--run',
        step,
        '--',
        '--project=storybook-light-small',
        '--project=storybook-light-large',
        ...files,
      ];
}

if (import.meta.main) {
  const step = process.argv[2] ?? '';
  if (step !== 'test' && step !== 'test:storybook') {
    throw new Error('Unknown suite');
  }
  const args = command(step, selection());
  if (args.length) {
    const child = spawnSync(process.execPath, args, {
      stdio: 'inherit',
      timeout: SUITE_TIMEOUT_MINUTES * 60_000,
    });
    if (child.error) {
      const message =
        'code' in child.error && child.error.code === 'ETIMEDOUT'
          ? `${step} timed out after ${SUITE_TIMEOUT_MINUTES} minutes`
          : child.error.message;
      process.stderr.write(`${message}\n`);
    }
    process.exitCode = child.status ?? 1;
  } else {
    process.stdout.write('No affected files\n');
  }
}
