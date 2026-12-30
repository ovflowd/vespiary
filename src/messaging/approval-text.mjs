import { scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, cutText } from '#core/text.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import { RUNNER_JOB_KIND } from '#services/constants.mjs';

import { SUMMARY_QUOTED } from './constants.mjs';

/** @import { Approval, Person } from '#services/types.d.ts' */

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
  const summary = cutText(collapseWhitespace(approval.summary), SUMMARY_QUOTED);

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
 * Where an approval can be read whole: its message may not hold all of it.
 *
 * @param {Approval} approval - The approval
 * @returns {string} The start of a sentence
 */
const readWhole = approval =>
  `Read all of it on the dashboard's Approvals page or with \`vespiary approvals show ${approval.ref}\`${promptPlace(approval)}`;

/**
 * Explains that a message which starts like an answer decided nothing, and how
 * to answer. With several approvals it names none, so nobody copies an answer
 * to the wrong one, and it offers no yes to what chat shows only in part.
 *
 * @param {Approval[]} about - The open approvals it named or quoted
 * @param {boolean} approvable - Whether chat may approve the first
 * @returns {string} The explanation
 */
export const notClear = (about, approvable) => {
  const [first] = /** @type {[Approval]} */ (about);
  const { ref } = first;

  if (about.length > 1) {
    return `Not decided: that is about more than one approval. Answer each in a message of its own: only \`yes\` or \`no\` as a reply to it, or with its ref. ${NOT_PASSED_ON}`;
  }

  if (lacksChange(first)) {
    return `Not decided. ${LACKS_CHANGE}. To deny it, send only \`no ${ref}\`. ${NOT_PASSED_ON}`;
  }

  return approvable
    ? `Not decided: to answer, send only \`yes ${ref}\` or \`no ${ref}\`. ${NOT_PASSED_ON}`
    : `Not decided: chat shows only part of \`${ref}\`. ${readWhole(first)}, and approve it there. To deny it, send only \`no ${ref}\`. ${NOT_PASSED_ON}`;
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

  const summary = scrubText(collapseWhitespace(first.summary), Infinity);

  return `That did not answer an approval. \`${first.ref}\` still waits:\n> ${cutText(summary, SUMMARY_QUOTED)}\n${readWhole(first)}; its message says how to answer.`;
};
