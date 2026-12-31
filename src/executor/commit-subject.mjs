import { COMMIT_SUBJECT_MAX } from '#services/constants.mjs';

const prefix =
  /^(?:(?:Fix|Review|Refresh base for|Integrate|Repair checks of)\s+)+/u;
const conventional = /^[a-z][a-z0-9-]*(?:\([^()\s]+\))?!?: \S/u;

/** Infer the project's style from the target, without executing repository code.
 * @param {string} log - Recent non-merge subjects
 * @returns {boolean} Whether the project consistently uses typed subjects */
export function typedHistory(log) {
  const subjects = log.trim().split('\n').filter(Boolean);
  return subjects.length > 0 && subjects.every(s => conventional.test(s));
}

/** Keep the body separate from the bounded subject, including on old jobs
 * whose title was the only available message.
 * @param {string} text - Work title or recorded message
 * @param {boolean} [typed] - Use Conventional Commits for plain titles
 * @returns {string} Message without any job labels */
export function workMessage(text, typed = false) {
  const [first, ...body] = text.trim().split('\n');
  const bare = first.replace(prefix, '').trim();
  // "Fix the login" is a person's own title unless a typed subject replaces it.
  let subject =
    bare && (typed || conventional.test(bare)) ? bare : first.trim();
  subject ||= 'Job changes';
  if (typed && !conventional.test(subject)) {
    subject = `fix: ${subject}`;
  }
  return [
    [...subject].slice(0, COMMIT_SUBJECT_MAX).join('').trimEnd(),
    ...body,
  ].join('\n');
}

/** @param {string} ref - Known target commit
 * @returns {string[]} Git arguments for a sample of the project's subjects */
export const recentSubjects = ref => [
  'log',
  '--no-show-signature',
  '--no-merges',
  '-10',
  '--format=%s',
  ref,
  '--',
];
