import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, cutText } from '#core/text.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import { RUNNER_JOB_KIND } from '#services/constants.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { SUMMARY_QUOTED } from './constants.mjs';

/** @import { Approval, Person } from '#services/types.d.ts' */

/**
 * @param {string} text - Text without a backtick
 * @returns {string} A Markdown code span.
 */
export const codeSpan = text => `\`${text}\``;

/**
 * Text somebody else wrote, as a message quotes it: on one line in a code span,
 * so it cannot style, link or pass for Vespiary's words. A backtick would end
 * the span early, so it becomes a look-alike, and a cut is spelled out.
 *
 * @param {string} text - The text
 * @param {number} limit - The most characters of it
 * @param {{ where?: string, wrap?: (kept: string) => string }} [options] - Where
 * the whole text is, when it is cut, and another way to close the span
 * @returns {string} The code span
 */
export const codeExcerpt = (text, limit, { where, wrap = codeSpan } = {}) => {
  const line = visibleText(
    collapseWhitespace(scrubText(text, Infinity))
  ).replaceAll('`', 'ˋ');

  return cutText(line, limit, { where, wrap });
};

/**
 * Masking runs again over a whole message, where it can take the closing mark
 * for part of a value it hides. A blank, or something there for it to take,
 * keeps the two apart. Where masking takes all that follows, the text loses
 * what would style or link it unquoted.
 *
 * @param {string} text - Text without a backtick
 * @returns {string} A code span, as whole as masking leaves it
 */
const lastingSpan = text =>
  [
    codeSpan(text),
    codeSpan(`${text} `),
    scrubText(codeSpan(`${text} … `), Infinity),
  ].find(span => span.endsWith('`') && scrubText(span, Infinity) === span) ??
  codeSpan(text.replaceAll('*', '').replaceAll('](', '] ('));

/**
 * `codeExcerpt` for a line of a message that is masked as a whole.
 *
 * @param {string} text - The text
 * @param {number} limit - The most characters of it
 * @param {string} [where] - Where the whole text is, when it is cut
 * @returns {string} The code span
 */
export const lineExcerpt = (text, limit, where) =>
  codeExcerpt(text, limit, { where, wrap: lastingSpan });

/**
 * The sentence that tells the channel who decided an approval.
 *
 * @param {Person} person - Who decided
 * @param {Approval} approval - The approval
 * @param {boolean} approve - Their answer
 * @returns {string} "Alice approved ref `K7Q2`." plus the summary quoted
 */
export const verdictText = (person, approval, approve) => {
  const verdict = approve ? 'approved' : 'denied';
  const summary = codeExcerpt(approval.summary, SUMMARY_QUOTED);

  return `${person.name} ${verdict} ref \`${approval.ref}\`.\n> ${summary}`;
};

/**
 * Explains that an approval cannot be answered any more.
 *
 * @param {Approval} approval - The approval
 * @returns {string} The explanation
 */
export const notOpen = approval => {
  const state = approval.state === 'pending' ? 'expired' : approval.state;

  return `Ref \`${approval.ref}\` is not open any more (${state}).`;
};

/** What became of a message that starts like an answer and is none. */
const NOT_PASSED_ON =
  'Your message was not passed on; a question reaches the orchestrator when it does not start with yes or no.';

/**
 * A held job's approval does not hold the prompt it would run.
 *
 * @param {Approval} approval - The approval
 * @returns {string} Where to read the prompt, to follow where to read the rest
 */
export const promptPlace = ({ kind, detail }) =>
  kind === RUNNER_JOB_KIND
    ? `, and the job's prompt with \`vespiary queue show ${detail.jobId}\``
    : '';

/**
 * Where an approval can be read whole: its message is only a short notice.
 *
 * @param {Approval} approval - The approval
 * @returns {string} The start of a sentence
 */
const readWhole = approval =>
  `Read all of it on the dashboard's Approvals page or with \`vespiary approvals show ${approval.ref}\`${promptPlace(approval)}`;

/**
 * Explains that a message which starts like an answer decided nothing, and how
 * to answer. With several approvals it names none, so nobody copies an answer
 * to the wrong one, and it offers no yes to what chat may not approve.
 *
 * @param {Approval[]} about - The open approvals it named or quoted
 * @param {boolean} approvable - Whether this chat may approve the first
 * @param {boolean} [kept] - Whether only private chat may not
 * @param {boolean} [grouped] - Whether there is a group
 * @returns {string} The explanation
 */
export const notClear = (about, approvable, kept, grouped) => {
  const [first] = /** @type {[Approval]} */ (about);
  const { ref } = first;

  if (about.length > 1) {
    return `Not decided: that is about more than one approval. Answer each in a message of its own: only \`yes\` or \`no\` as a reply to it, or with its ref. ${NOT_PASSED_ON}`;
  }

  if (lacksChange(first)) {
    return `Not decided. ${LACKS_CHANGE}. To deny it, send only \`no ${ref}\`. ${NOT_PASSED_ON}`;
  }

  if (approvable) {
    return `Not decided: to answer, send only \`yes ${ref}\` or \`no ${ref}\`. ${NOT_PASSED_ON}`;
  }
  const bar = kept
    ? 'can’t be approved in a private chat'
    : 'can only be approved on the dashboard';
  const there = kept && grouped ? 'there or in the group' : 'there';

  return `Not decided: \`${ref}\` ${bar}. ${readWhole(first)}, and approve it ${there}. To deny it, send only \`no ${ref}\`. ${NOT_PASSED_ON}`;
};

/**
 * Explains that a message which goes on as ordinary text answered no approval.
 * It says what the approval is about and offers no answer to copy: the sender
 * may only have asked something.
 *
 * @param {Approval[]} about - The open approvals it named or quoted, none for a
 * yes or no to nothing
 * @returns {string} The explanation
 */
export const stillOpen = ([first, ...others]) => {
  if (!first) {
    return 'An approval still waits. Reply to its message to answer it.';
  }
  if (others.length > 0) {
    return 'That did not answer an approval. More than one still waits; their messages say how to answer.';
  }

  const summary = codeExcerpt(first.summary, SUMMARY_QUOTED);

  return `That did not answer an approval. \`${first.ref}\` still waits:\n> ${summary}\n${readWhole(first)}; its message says how to answer.`;
};
