/** Checks that commit subjects follow Conventional Commits, for the commit-msg hook and CI. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TYPES = [
  'build',
  'chore',
  'ci',
  'docs',
  'feat',
  'fix',
  'perf',
  'refactor',
  'revert',
  'style',
  'test',
];
const CONVENTIONAL = new RegExp(
  `^(${TYPES.join('|')})(\\([^()\\s]+\\))?!?: \\S`
);
/** Git writes these itself, and a rebase or a merge replaces them later. */
const TEMPORARY = /^(Merge |fixup! |squash! |amend! )/;

/**
 * Whether a commit subject is a Conventional Commit.
 * @param {string} subject - The first line of the message
 * @returns {boolean}
 * Whether the subject matches a supported conventional commit type.
 */
export const isConventional = subject => CONVENTIONAL.test(subject);

/**
 * The subject of a message file as Git hands it to the hook.
 * @param {string} message - The file's text
 * @returns {string} The first nonblank, non-comment line, or an empty string.
 */
export const subjectOf = message =>
  message.split('\n').find(line => line.trim() && !line.startsWith('#')) ?? '';

/**
 * Whether the hook lets a message through.
 * @param {string} message - The file's text
 * @returns {boolean}
 * Whether the subject is conventional or a temporary Git subject.
 */
export const acceptsMessage = message => {
  const subject = subjectOf(message);
  return isConventional(subject) || TEMPORARY.test(subject);
};

const help = `Use "type(scope): subject", where type is one of ${TYPES.join(', ')}.`;

/**
 * Runs the hook on a message file, or checks every commit but merges with `--history`.
 * @param {string} argument - A message file or `--history`
 */
const main = argument => {
  let refused;
  if (argument === '--history') {
    const log = execFileSync('git', ['log', '--no-merges', '--format=%h %s'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    refused = log
      .split('\n')
      .filter(line => line && !isConventional(line.replace(/^\S+ /, '')));
  } else {
    const message = readFileSync(argument, 'utf8');
    refused = acceptsMessage(message) ? [] : [subjectOf(message)];
  }
  if (refused.length) {
    process.stderr.write(
      `Not a Conventional Commit:\n  ${refused.join('\n  ')}\n${help}\n`
    );
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  main(process.argv[2]);
}
