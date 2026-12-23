/** @import { LandingChange } from './decision-types.d.ts' */

/**
 * What a chat app is told about the change a landing adds. Vespiary never sends
 * the address, because a chat cannot show who wrote one. A host is named only
 * if no app can take its name for a link, as it does with a dot or a port.
 *
 * @param {LandingChange | null | undefined} change - From the landing decision
 * @returns {string[]} The line, none for an approval that lands nothing
 */
export const changeNotice = change => {
  if (change === undefined) {
    return [];
  }
  if (!change) {
    return ['Open Approvals to see how to check the change.'];
  }

  const host = /^[a-z\d]+$/i.test(change.host) ? change.host : 'its Git host';

  return [`Open Approvals to see the change on ${host}.`];
};
