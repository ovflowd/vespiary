/** @import { Approval, Entry } from './types.d.ts' */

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
 * @returns {Approval[]} Approvals of exactly this base, candidate and review */
export const ofThisVersion = entry =>
  approvalsOf(entry).filter(
    ({ base, candidate, review }) =>
      base === entry.base &&
      candidate === entry.candidate &&
      (!review || review === entry.review)
  );

/** Keep one person's approval of the tested version. It also takes back their
 * own rejection.
 * @param {Entry} entry - Tested work
 * @param {{by:string,at:number,passkey?:string}} given - Who approved, when and with what */
export const addApproval = (entry, given) => {
  const held = ofThisVersion(entry);
  const { base, candidate, review, head } = entry;
  entry.approvals = held.some(({ by }) => by === given.by)
    ? held
    : [...held, { ...given, base, candidate, review, head }];
  const lifted = entry.lifted?.[given.by] ?? 0;
  entry.lifted = { ...entry.lifted, [given.by]: Math.max(lifted, given.at) };
};

/** Drop what these people approved. The mark that there were enough goes too.
 * @param {Entry} entry - Work they turned down
 * @param {string[]} people - Who */
export const forgetApprovals = (entry, people) => {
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
