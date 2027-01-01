import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'es-module-lexer/minimal';

import { pathExistsSync } from '#core/file-entry.mjs';

import { MENTIONS, TEST, installed, literal, loads } from './check-paths.mjs';

/** Searches the whole tree for installs from the npm registry. */
const GUARD = '.github/__tests__/workflows.test.mjs';

/** Tests that read modules below a folder by path, or start the CLI or the
 * daemon as a program, which no import shows. `job-end` and `e2e/smoke` start
 * the CLI too. They are left to the full suite on GitHub, as they would double
 * the wait for a small change.
 * @type {Record<string,string[]>} */
const SCANS = {
  src: [
    GUARD,
    'deploy/__tests__/cloud-metadata.test.mjs',
    'deploy/__tests__/coder.test.mjs',
    'docs/__tests__/docs.test.mjs',
    'scripts/__tests__/sync-release-provenance.test.mjs',
    'src/__tests__/activation.test.mjs',
    'src/__tests__/daemon.test.mjs',
    'src/__tests__/own-programs.test.mjs',
    'src/__tests__/test-paths.test.mjs',
    'src/api/__tests__/page-cache.test.mjs',
    'src/access/__tests__/access.test.mjs',
    'src/cli/__tests__/agent-commands.test.mjs',
    'src/core/__tests__/cut-text.test.mjs',
    'src/core/__tests__/events.test.mjs',
    'src/executor/__tests__/command-advice.test.mjs',
    'src/executor/__tests__/nested-repository-commands.test.mjs',
    'src/executor/git-jail/__tests__/life.test.mjs',
    'src/git/__tests__/real-commits.test.mjs',
    'src/security/__tests__/gate.test.mjs',
    'src/updates/__tests__/container.test.mjs',
    'web/js/lib/__tests__/audit-actions.test.mjs',
    'web/js/lib/__tests__/queue-titles.test.mjs',
    'web/js/pages/logs/__tests__/rows.test.mjs',
  ],
  web: [
    GUARD,
    'src/cli/__tests__/parity.test.mjs',
    'web/js/__tests__/model-select.test.mjs',
    'web/js/__tests__/native-title.test.mjs',
    'web/js/__tests__/routes.test.mjs',
    'web/js/__tests__/static.test.mjs',
    'web/js/components/__tests__/markdown-field.test.mjs',
    'web/js/components/__tests__/stories.test.mjs',
    'web/js/lib/__tests__/integration-kinds.test.mjs',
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
 * @param {string} path - Repository-relative file
 * @returns {{ files: RegExp;
 * names: (path: string) => RegExp;
 * tests: string[];
 * stories?: true;
 * } | undefined} The first matching asset entry, or undefined for source files.
 */
const assetOf = path => ASSETS.find(({ files }) => files.test(path));

/**
 * @param {string} path - Changed module
 * @returns {string[]}
 * Discovery patterns for the top-level directory, possibly empty.
 */
const scansOf = path => SCANS[path.split('/')[0] ?? ''] ?? [];

/**
 * @param {string} path - Absolute or native path
 * @returns {string} A path relative to the checkout, using forward slashes.
 */
const local = path => relative(process.cwd(), path).split(sep).join('/');

/** @param {string} file - Importing module
 * @param {string} specifier - Relative path or package import
 * @returns {string} Repository-relative module path */
function dependency(file, specifier) {
  const root = process.cwd();
  return relative(
    root,
    specifier.startsWith('#')
      ? fileURLToPath(import.meta.resolve(specifier))
      : resolve(root, dirname(file), specifier.split(/[?#]/)[0])
  )
    .split(sep)
    .join('/');
}

/** Manifest entries whose package is a folder of the project. */
const LOCAL_PACKAGE = /^(?:(?:file|link|portal|workspace):|[.~/])/;

/** The names under which the project's own packages can be imported.
 * @returns {Set<string>} Package names */
function localPackages() {
  const names = new Set();
  const { name } = JSON.parse(
    readFileSync('package.json', 'utf8'),
    (key, value) => {
      if (typeof value === 'string' && LOCAL_PACKAGE.test(value)) {
        names.add(key);
      }
      return value;
    }
  );
  return names.add(name);
}

/**
 * Computed and opaque test dependencies cannot be ruled out, but they stay in
 * their top folder.
 * @param {string} file - Module with a dependency nobody can name
 * @param {Set<string>} changed - Seeds for the traversal
 * @param {string[]} paths - Changed modules
 * @returns {boolean} Whether the traversal can continue */
function keepUnknown(file, changed, paths) {
  // Only computes vendor grammar URLs (vendor edits run in full).
  if (file === 'web/js/components/markdown/highlight.mjs') {
    return true;
  }
  if (!TEST.test(file)) {
    return false;
  }
  if (
    paths.some(
      path => !TEST.test(path) && path.split('/')[0] === file.split('/')[0]
    )
  ) {
    changed.add(file);
  }
  return true;
}

/**
 * @param {Set<string>} modules - Pending and visited modules
 * @param {Map<string,string[]>} parents - Reverse import graph
 * @param {Set<string>} changed - Seeds for the traversal
 * @param {string[]} paths - Changed modules
 * @returns {boolean} Whether dependency traversal can safely continue.
 */
function connect(modules, parents, changed, paths) {
  const packages = localPackages();
  /** @param {string} path - Dependency
   * @param {string} file - Its reader */
  const link = (path, file) => {
    const list = parents.get(path) ?? [];
    list.push(file);
    parents.set(path, list);
  };
  for (const file of modules) {
    /** @param {string} name - Specifier in a call
     * @returns {string|undefined} Repository path, if it leads to one */
    const attempt = name => {
      try {
        return dependency(file, name);
      } catch {
        return undefined;
      }
    };
    const source = readFileSync(file, 'utf8');
    const names = parse(source, file)[0]
      .filter(({ d }) => d !== -2)
      .map(({ n }) => n);
    const imported = names.flatMap(n =>
      n && !installed(n, packages) ? [dependency(file, n)] : []
    );
    if (imported.some(p => !p || p === '..' || p.startsWith('../'))) {
      return false;
    }
    const text = source.replaceAll(MENTIONS, '');
    const loaded = loads(text, packages).map(attempt);
    const known = loaded.filter(p => p && pathExistsSync(p));
    if (
      (names.some(n => !n) || known.length < loaded.length) &&
      !keepUnknown(file, changed, paths)
    ) {
      return false;
    }
    for (const path of [...imported, ...known]) {
      if (path?.endsWith('.mjs')) {
        modules.add(path);
        link(path, file);
      }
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

/** Programs and setup of many tests. */
const SETUP = /\/fixtures([./-]|$)|\/(setup|preview|config)\.|\.config\.mjs$/;

/**
 * Any test can depend on these, so the usual choice runs everything. The
 * quick one knows their readers. It does not know those of any other file, and
 * a changed list of slow tests must not choose what checks it.
 */
const SHARED = [
  SETUP,
  /^(bin|scripts|deploy|\.storybook)\//,
  /\.test\.mjs$/,
  /^(package(-lock)?\.json|THIRD_PARTY_NOTICES|test\/slow-stories\.json)$/,
];

/** No text tells which tests a package reaches. */
export const PACKAGES = /^package(-lock)?\.json$/;

/**
 * @param {string} path - Changed file
 * @returns {boolean} Whether imports show everything that depends on it
 */
const isSource = path =>
  /^(src|web\/js)\/[\w./-]+\.mjs$/.test(path) && !SETUP.test(path);

/**
 * Programs and files of a deployment are started or read by their name.
 *
 * @param {string[]} paths - Changed shared files
 * @param {Graph} graph - Gets the modules that name one as its importers
 */
function linkNames(paths, { modules, parents }) {
  const named = paths.filter(path => !PACKAGES.test(path));
  if (!named.length) {
    return;
  }
  for (const file of modules) {
    const text = readFileSync(file, 'utf8').replaceAll(MENTIONS, '');
    for (const path of named) {
      const name = basename(extname(path) ? path : dirname(path));
      if (file !== path && new RegExp(`\\b${literal(name)}\\b`).test(text)) {
        parents.set(path, [...(parents.get(path) ?? []), file]);
      }
    }
  }
}

/** How many tests the quick choice keeps for a module, however slow. */
const NEAREST = 3;

/**
 * Goes from importer to importer until enough tests are found, and takes all
 * that are equally near. A test is the nearest one to itself. The test named
 * after the module is near too, as it can load it through a whole daemon.
 *
 * @param {string} path - Changed module
 * @param {Graph} graph - Who imports what
 * @returns {string[]} The nearest tests, fewer when no more can load it. The
 * one with its name may not exist.
 */
function nearest(path, { tests, parents }) {
  const seen = new Set([path]);
  let edge = [path];
  /** @type {string[]} */
  let found = [];
  while (edge.length && found.length < NEAREST) {
    const importers = new Set(edge.flatMap(file => parents.get(file) ?? []));
    edge = [...importers.difference(seen)];
    edge.forEach(file => seen.add(file));
    found = tests.filter(file => seen.has(file));
  }
  return [
    ...found,
    `${dirname(path)}/__tests__/${basename(path, '.mjs')}.test.mjs`,
  ];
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

/** @returns {{tests:string[],stories:string[],shared:string[]}} Entry points */
const entryPoints = () => ({
  tests: globSync('{src,web,deploy,docs,scripts,.github}/**/*.test.mjs').map(
    local
  ),
  stories: globSync('web/js/components/__tests__/*.stories.mjs').map(local),
  shared: globSync('.storybook/*.mjs').map(local),
});

/** @typedef {ReturnType<typeof entryPoints> & {modules:Set<string>,parents:Map<string,string[]>,always:Set<string>}} Graph */

/** @param {string[]} paths - Changed modules
 * @returns {Graph|null} Who imports what, and the tests that always run */
function graphOf(paths) {
  const entries = entryPoints();
  const { tests, stories, shared } = entries;
  if ([tests, stories, shared].some(group => !group.length)) {
    return null;
  }
  const modules = new Set([...tests, ...stories, ...shared]);
  const always = new Set();
  /** @type {Map<string,string[]>} */
  const parents = new Map();
  return connect(modules, parents, always, paths)
    ? { ...entries, modules, parents, always }
    : null;
}

/**
 * Walk from every runner entry point, then propagate changes back through
 * importers. A visited set in each direction handles circular imports.
 * @param {string[]} paths - Repository-relative changed files
 * @param {Set<string>} [slow] - Tests to leave out, unless they changed or are
 * among the nearest to a changed module. With them, a shared file selects
 * every other test
 * @returns {{ test: string[]; 'test:storybook': string[]; leftOut?: string[]; shared?: string[] } | null}
 * Affected files by runner, or null when selection would be unsafe.
 */
export function affected(paths, slow) {
  const assets = paths.filter(assetOf);
  const inputs = paths.filter(path => !assetOf(path));
  if (
    !paths.length ||
    assets.some(path => !pathExistsSync(path)) ||
    inputs.some(
      path =>
        !(isSource(path) || (slow && SHARED.some(kind => kind.test(path)))) ||
        !pathExistsSync(path)
    )
  ) {
    return null;
  }

  const graph = graphOf(inputs);
  if (!graph) {
    return null;
  }
  const { tests, stories, shared, modules, parents } = graph;
  const changed = new Set([
    ...inputs,
    ...inputs.flatMap(scansOf),
    ...graph.always,
  ]);
  if (inputs.some(path => isSource(path) && !modules.has(path))) {
    return null;
  }
  spread(changed, parents);
  if (!slow && shared.some(file => changed.has(file))) {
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
  const test = tests.filter(file => changed.has(file));
  if (!slow) {
    return { test, 'test:storybook': drawn };
  }
  const common = inputs.filter(path => {
    const reached = new Set([path]);
    spread(reached, parents);
    return !isSource(path) || shared.some(file => reached.has(file));
  });
  linkNames(common, graph);
  const near = new Set(inputs.flatMap(path => nearest(path, graph)));
  const all = common.length ? tests : test;
  const leftOut = all.filter(file => slow.has(file) && !near.has(file));
  return {
    test: all.filter(file => !leftOut.includes(file)),
    'test:storybook': common.length ? stories : drawn,
    leftOut,
    shared: common,
  };
}
