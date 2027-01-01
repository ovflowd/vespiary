import { readerFor } from '#executor/check-report.mjs';

/** @import { Approval, Entry, Lane } from './types.d.ts' */

// The approvals an entry stores. Which of them count is in `approvals.mjs`.

/** The approvals an entry holds. Until 0.2.0 it held one, in `approved`.
 * @param {Entry} entry - Queue entry
 * @returns {Approval[]} Approvals, which may be of an earlier version */
export const approvalsOf = ({
  approvals,
  approved,
  approvedBase,
  approvedHead,
}) =>
  approvals ??
  (approved
    ? [{ by: approved, base: approvedBase, candidate: approvedHead }]
    : []);

/** @param {Entry} entry - Queue entry
 * @param {Approval} approval - One of its approvals
 * @returns {boolean} Whether it was given on exactly this base, candidate and review */
export const givenOn = (entry, { base, candidate, review }) =>
  base === entry.base &&
  candidate === entry.candidate &&
  (!review || review === entry.review);

/** An approval is of the reviewed change, so it stays when the queue rebuilds
 * that change on a target that moved, but not on anything an agent wrote to make
 * it fit, nor where this candidate asks for a look of its own. One from an
 * earlier release says nothing about what it was given under, so it counts for
 * its own candidate only.
 * @param {Entry} entry - Queue entry
 * @param {Approval} approval - One of its approvals
 * @returns {boolean} Whether it is about the work the entry holds */
const carries = (entry, { terms, review, head, fork, commitOnly }) =>
  !commitOnly &&
  !entry.needsLook &&
  Boolean(terms) &&
  !entry.repair &&
  review === entry.review &&
  head === entry.head &&
  fork === entry.reviewedBase;

/** @param {Entry} entry - Queue entry
 * @returns {Approval[]} Approvals that are about it as it is now */
export const ofThisVersion = entry =>
  approvalsOf(entry).filter(
    approval => givenOn(entry, approval) || carries(entry, approval)
  );

/** @param {Lane} lane - Queue of the entry
 * @param {Entry} entry - Work about to be approved
 * @returns {{terms:string,target:string|undefined}} The settings it is approved under, and the commit of the target below it */
export const boundTo = ({ terms }, { under, base }) => ({
  terms,
  target: under ?? base,
});

/** Keep one person's approval of the tested version. It also takes back their
 * own rejection.
 * @param {Entry} entry - Tested work
 * @param {Omit<Approval,'at'> & {at:number}} given - Who approved, when, with what and bound to what */
export const addApproval = (entry, given) => {
  const held = ofThisVersion(entry);
  const { base, candidate, review, head, reviewedBase: fork } = entry;
  const version = { base, candidate, review, head, fork };
  entry.approvals = held.some(({ by }) => by === given.by)
    ? held
    : [...held, { ...version, ...given }];
  delete entry.ready;
  const lifted = entry.lifted?.[given.by] ?? 0;
  entry.lifted = { ...entry.lifted, [given.by]: Math.max(lifted, given.at) };
};

/** Drop what these people approved. The mark that there were enough goes too.
 * @param {Entry} entry - Work they turned down
 * @param {string[]} people - Who */
export const forgetApprovals = (entry, people) => {
  delete entry.accepted;
  const held = approvalsOf(entry);
  const kept = held.filter(({ by }) => !people.includes(by));
  if (kept.length === held.length) {
    return;
  }
  unapprove(entry);
  entry.approvals = kept;
  if (entry.state === 'approved') {
    entry.state = 'needs decision';
  }
};

/** Drop every approval, and with them the mark that there were enough.
 * @param {Entry} entry - Work that may not land on them */
export const unapprove = entry => {
  delete entry.approvals;
  delete entry.approved;
  delete entry.approvedBase;
  delete entry.approvedHead;
};
/** Reader evidence comes from project code and requires a person's approval.
 * @param {Entry} entry - Tested candidate
 * @param {{checks?:string[][],checkReaders?:Parameters<typeof readerFor>[1]}} policy - Queue policy
 * @returns {boolean} Whether a standing approval cannot cover the result */
export function inherited(entry, policy) {
  return Boolean(
    entry.results?.some(
      (result, i) =>
        result !== 'ok' &&
        readerFor(policy.checks?.[i] ?? [], policy.checkReaders)
    )
  );
}
