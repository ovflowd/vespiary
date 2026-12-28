import { execFileSync, spawnSync } from 'node:child_process';

import { affected } from '#executor/node-es-modules.mjs';
export { affected };

// The full suite can take close to an hour on a small job node.
export const SUITE_TIMEOUT_MINUTES = 90;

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
 * Changes on main after this branch left it are not this branch's.
 *
 * @returns {string} The commit where this branch left it.
 */
export const base = () =>
  git(
    'merge-base',
    'HEAD',
    // On the 0.2.0 branch. Back to origin/main before it merges there.
    process.env.VESPIARY_TEST_BASE || 'origin/0.2.0'
  ).trim();

/**
 * Include staged, unstaged and newly created files.
 * @param {string} commit - Commit to compare the working tree with
 * @returns {string[]} Repository-relative paths from the working tree and index.
 */
export function changes(commit) {
  const tracked = git(
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    commit,
    '--'
  );
  const added = git('ls-files', '--others', '--exclude-standard', '-z');
  return (tracked + added).split('\0').filter(Boolean);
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
    return affected(changes(base()));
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
