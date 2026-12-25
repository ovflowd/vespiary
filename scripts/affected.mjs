import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { initSync, parse } from 'es-module-lexer';

// The full suite can take close to an hour on a small job node.
export const SUITE_TIMEOUT_MINUTES = 90;

/** Tests that read every module below a folder, which no import shows.
 * @type {Record<string,string[]>} */
const SCANS = {
  src: [
    'src/core/__tests__/events.test.mjs',
    'web/js/pages/logs/__tests__/rows.test.mjs',
  ],
  web: [
    'web/js/__tests__/model-select.test.mjs',
    'web/js/__tests__/native-title.test.mjs',
    'web/js/components/__tests__/stories.test.mjs',
  ],
};

/** @param {string} path - Changed module */
const scansOf = path => SCANS[path.split('/')[0] ?? ''] ?? [];

/** @param {string[]} args - Read history from the checkout backing a review export. */
function git(...args) {
  return execFileSync('git', args, {
    cwd: process.env.VESPIARY_GATE_REPO || process.cwd(),
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Include staged, unstaged and newly created files. */
function changes() {
  const base = git(
    'merge-base',
    'HEAD',
    process.env.VESPIARY_TEST_BASE || 'origin/main'
  ).trim();
  const tracked = git('diff', '--name-only', '--no-renames', '-z', base, '--');
  const added = git('ls-files', '--others', '--exclude-standard', '-z');
  return (tracked + added).split('\0').filter(Boolean);
}

/** @param {string} path - Absolute or native path */
const local = path => relative(process.cwd(), path).split(sep).join('/');

/**
 * @param {Set<string>} modules - Pending and visited modules
 * @param {Map<string,string[]>} parents - Reverse import graph
 * @param {Set<string>} changed - Seeds for the traversal
 * @param {string[]} paths - Changed modules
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
 * Walk from every runner entry point, then propagate changes back through
 * importers. A visited set in each direction handles circular imports.
 * @param {string[]} paths - Repository-relative changed files
 */
export function affected(paths) {
  const notes = paths.includes('CHANGELOG.md');
  const inputs = paths.filter(path => path !== 'CHANGELOG.md');
  if (
    !paths.length ||
    inputs.some(
      path =>
        !/^(src|web\/js)\/[\w./-]+\.mjs$/.test(path) ||
        /\/(fixtures|setup|preview|config)([./-]|$)|\.config\.mjs$/.test(
          path
        ) ||
        !existsSync(path)
    )
  ) {
    return null;
  }

  initSync();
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
  if (notes) {
    for (const test of tests) {
      if (
        test.startsWith('docs/') ||
        readFileSync(test, 'utf8').includes('CHANGELOG.md')
      ) {
        changed.add(test);
      }
    }
  }
  /** @type {Map<string,string[]>} */
  const parents = new Map();
  if (!connect(modules, parents, changed, inputs)) {
    return null;
  }
  if (inputs.some(path => !modules.has(path))) {
    return null;
  }
  for (const file of changed) {
    for (const parent of parents.get(file) ?? []) {
      changed.add(parent);
    }
  }
  if (shared.some(file => changed.has(file))) {
    return null;
  }
  return {
    test: tests.filter(file => changed.has(file)),
    'test:storybook': stories.filter(file => changed.has(file)),
  };
}

/** Fall back to the original commands on missing history or graph errors. */
export function selection() {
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
  '--import',
  './src/__tests__/fixtures/machine.mjs',
];

/**
 * @param {string} step - Gate script
 * @param {ReturnType<typeof selection>} selected - Null runs the full suites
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
