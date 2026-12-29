import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'es-module-lexer/minimal';
/** @typedef {Map<string,string>} Sources */

import { pathExistsSync } from '#core/file-entry.mjs';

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
 * @param {string} path - Absolute or native path
 * @returns {string} A path relative to the checkout, using forward slashes.
 */
const local = path => relative(process.cwd(), path).split(sep).join('/');

/** The daemon only reads Git blobs, never a path from the job.
 * @param {string} file - Module
 * @param {Sources} [tree] - Fixed repository snapshot
 * @returns {string} Source */
function read(file, tree) {
  if (!tree) {
    return readFileSync(file, 'utf8');
  }
  const text = tree.get(file);
  if (text === undefined) {
    throw new Error('Missing module');
  }
  return text;
}

/**
 * Resolve the static package imports used by the adapter. Other mapping
 * forms require Node's resolver and make the immutable graph uncertain.
 * @param {string} specifier - Package import
 * @param {string} file - Importing module
 * @param {Sources} tree - Pinned sources and manifests
 * @param {Map<string,unknown>} manifests - Parsed manifests by package directory
 * @returns {string|undefined} Verified repository path
 */
function pinnedImport(specifier, file, tree, manifests) {
  let dir = posix.dirname(file);
  while (dir !== '.' && !tree.has(posix.join(dir, 'package.json'))) {
    dir = posix.dirname(dir);
  }
  if (!manifests.has(dir)) {
    const source = tree.get(posix.join(dir, 'package.json'));
    if (!source) {
      return;
    }
    manifests.set(dir, JSON.parse(source).imports);
  }
  const imports = manifests.get(dir);
  if (!imports || typeof imports !== 'object' || Array.isArray(imports)) {
    return;
  }
  const target = importTarget(
    specifier,
    /** @type {Record<string,unknown>} */ (imports)
  );
  if (
    typeof target !== 'string' ||
    !target.startsWith('./') ||
    /[%\\?#*]/.test(target) ||
    target
      .slice(2)
      .split('/')
      .some(p => !p || p === '.' || p === '..' || p === 'node_modules')
  ) {
    return;
  }
  const path = posix.join(dir, target);
  return tree.has(path) ? path : undefined;
}

/** @param {string} specifier - Package import
 * @param {Record<string,unknown>} entries - Manifest imports
 * @returns {unknown} Static mapping, if it can be resolved */
function importTarget(specifier, entries) {
  if (Object.hasOwn(entries, specifier)) {
    return entries[specifier];
  }
  const keys = Object.keys(entries).filter(k => k.includes('*'));
  if (keys.some(k => !/^[^*]+\*$/.test(k))) {
    return;
  }
  const match = keys
    .filter(
      k => specifier.startsWith(k.slice(0, -1)) && specifier.length >= k.length
    )
    .toSorted((a, b) => b.length - a.length)[0];
  const pattern = match && entries[match];
  if (match && typeof pattern === 'string') {
    return pattern.replaceAll('*', () => specifier.slice(match.length - 1));
  }
}

/** @param {string} file - Importing module
 * @param {string} specifier - Relative path or package import
 * @param {Sources|undefined} tree - Pinned repository, when supplied
 * @param {Map<string,unknown>} manifests - Parsed manifests
 * @returns {string|undefined} Repository-relative module path */
function dependency(file, specifier, tree, manifests) {
  const alias = specifier.startsWith('#');
  const relativePath = specifier.split(/[?#]/)[0];
  if (tree) {
    if (
      !alias &&
      (!/^\.\.?\//.test(relativePath) || /[%\\]/.test(relativePath))
    ) {
      return;
    }
    const target = alias
      ? pinnedImport(specifier, file, tree, manifests)
      : posix.join(posix.dirname(file), relativePath);
    // A pinned graph cannot skip an opaque intermediate.
    return target?.endsWith('.mjs') ? target : undefined;
  }
  const root = process.cwd();
  return relative(
    root,
    alias
      ? fileURLToPath(import.meta.resolve(specifier))
      : resolve(root, dirname(file), relativePath)
  )
    .split(sep)
    .join('/');
}

/**
 * @param {Set<string>} modules - Pending and visited modules
 * @param {Map<string,string[]>} parents - Reverse import graph
 * @param {Set<string>} changed - Seeds for the traversal
 * @param {{paths:string[],tree?:Sources}} input - Changes and repository snapshot
 * @returns {boolean} Whether dependency traversal can safely continue.
 */
function connect(modules, parents, changed, { paths, tree }) {
  /** @type {Map<string,unknown>} */
  const manifests = new Map();
  for (const file of modules) {
    const source = read(file, tree);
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
      const path = dependency(file, n, tree, manifests);
      if (!path || path === '..' || path.startsWith('../')) {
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
 * @param {Sources} [tree] - Fixed repository snapshot
 * @returns {string[]}
 * Tests that may read the changed assets without importing them.
 */
function readers(assets, modules, tests, tree) {
  const found = [];
  const sources = [...modules].map(file => [
    file,
    read(file, tree).replaceAll(MENTIONS, ''),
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

/** @param {Sources} [tree] - Fixed snapshot
 * @returns {{tests:string[],stories:string[],shared:string[]}} Entry points */
function entryPoints(tree) {
  const files = tree ? [...tree.keys()] : [];
  const tests = tree
    ? files.filter(f =>
        /^(src|web|deploy|docs|scripts|\.github)\/.*\.test\.mjs$/.test(f)
      )
    : globSync('{src,web,deploy,docs,scripts,.github}/**/*.test.mjs').map(
        local
      );
  const stories = tree
    ? files.filter(f =>
        /^web\/js\/components\/__tests__\/[^/]+\.stories\.mjs$/.test(f)
      )
    : globSync('web/js/components/__tests__/*.stories.mjs').map(local);
  const shared = tree
    ? files.filter(f => /^\.storybook\/[^/]+\.mjs$/.test(f))
    : globSync('.storybook/*.mjs').map(local);
  return { tests, stories, shared };
}

/**
 * Walk from every runner entry point, then propagate changes back through
 * importers. A visited set in each direction handles circular imports.
 * @param {string[]} paths - Repository-relative changed files
 * @param {Sources} [tree] - Fixed repository snapshot
 * @returns {{ test: string[]; 'test:storybook': string[]; } | null}
 * Affected files by runner, or null when selection would be unsafe.
 */
export function affected(paths, tree) {
  const assets = paths.filter(assetOf);
  const inputs = paths.filter(path => !assetOf(path));
  if (
    !paths.length ||
    paths.includes('src/executor/node-es-modules.mjs') ||
    assets.some(path => !(tree ? tree.has(path) : pathExistsSync(path))) ||
    inputs.some(
      path =>
        !/^(src|web\/js)\/[\w./-]+\.mjs$/.test(path) ||
        /\/fixtures([./-]|$)|\/(setup|preview|config)\.|\.config\.mjs$/.test(
          path
        ) ||
        !(tree ? tree.has(path) : pathExistsSync(path))
    )
  ) {
    return null;
  }

  const { tests, stories, shared } = entryPoints(tree);
  if ([tests, stories, shared].some(group => !group.length)) {
    return null;
  }
  const modules = new Set([...tests, ...stories, ...shared]);
  const changed = new Set([...inputs, ...inputs.flatMap(scansOf)]);
  /** @type {Map<string,string[]>} */
  const parents = new Map();
  if (!connect(modules, parents, changed, { paths: inputs, tree })) {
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
  for (const file of readers(assets, modules, tests, tree)) {
    changed.add(file);
  }
  spread(changed, parents);
  return {
    test: tests.filter(file => changed.has(file)),
    'test:storybook': drawn,
  };
}
