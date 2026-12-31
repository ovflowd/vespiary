import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { affected, PACKAGES } from './node-es-modules.mjs';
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
 * @param {string} [list] - File with the seconds of each slow test
 * @returns {Set<string>} The slow tests, none if nobody can read the list, so
 * that the quick choice then leaves nothing out
 */
export function slowTests(
  list = join(import.meta.dirname, '../test/slow-files.json')
) {
  try {
    return new Set(Object.keys(JSON.parse(readFileSync(list, 'utf8'))));
  } catch {
    return new Set();
  }
}

/**
 * @param {string[]} leftOut - Slow tests the quick choice did not run
 * @param {string[]} [shared] - Changed files that any test can depend on
 * @returns {string} What a reader must know before trusting the result
 */
export function quickNote(leftOut, shared = []) {
  const notes = [
    `--quick left out ${leftOut.length} slow test file(s), so this is not the full check. npm run gate -- --changed and GitHub run them.`,
  ];
  if (shared.length) {
    const more = shared.length > 3 ? ` and ${shared.length - 3} more` : '';
    notes.push(
      `Any test can depend on ${shared.slice(0, 3).join(', ')}${more}: every fast test ran, but only the nearest slow ones.`
    );
  }
  if (shared.some(path => PACKAGES.test(path))) {
    notes.push(
      'Nothing tells which slow tests a changed package reaches, so it can still break them.'
    );
  }
  return notes.join(' ');
}

/**
 * Fall back to the original commands on missing history or graph errors.
 * Quick does so too, but for shared files, whose reach is known.
 *
 * @param {boolean} [quick] - Leave out slow tests that are not near the change
 * @returns {ReturnType<typeof affected>}
 * Affected files by runner, or null to run both original commands.
 */
export function selection(quick) {
  // For whoever wants the whole suite, a merge queue's check for example.
  if (process.env.VESPIARY_TEST_FULL) {
    return null;
  }
  try {
    return affected(changes(), quick ? slowTests() : undefined);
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
  // The stories have no quick choice, so a shared file runs all of them.
  const stories = step === 'test:storybook' && !selected?.shared?.length;
  if (!selected || (step !== 'test' && !stories)) {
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
  const selected = selection(process.argv[3] === '--quick');
  const args = command(step, selected);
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
  if (step === 'test' && selected?.leftOut?.length) {
    process.stdout.write(`${quickNote(selected.leftOut, selected.shared)}\n`);
  }
}
