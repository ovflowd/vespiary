import { DEFAULT_GIT_EMAIL } from './constants.mjs';

/** @import { FinalizeInput, GitConfigPair } from './types.d.ts' */

/**
 * Who a commit of the executor names, whatever the daemon's user has set for
 * itself: Git takes `author.*` and `committer.*` before `user.*`. The message
 * is UTF-8 as the executor writes it, without a header that says otherwise.
 *
 * @param {FinalizeInput['gitUser']} gitUser - The identity of the project
 * @returns {GitConfigPair[]} Keys and values
 */
export const committerSettings = ({ name, email }) => {
  const address = email ?? DEFAULT_GIT_EMAIL;
  return [
    ...['user', 'author', 'committer'].flatMap(who => [
      /** @type {GitConfigPair} */ ([`${who}.name`, name]),
      /** @type {GitConfigPair} */ ([`${who}.email`, address]),
    ]),
    ['i18n.commitEncoding', 'UTF-8'],
  ];
};

/**
 * What a candidate of the merge queue takes from nobody's settings. The node
 * with the project's key signs for another node only the commit it worked out
 * itself, byte for byte, so each node has to make the same one: no hook adds
 * to it, a copied message is stored as Git stores one by default, and a merge
 * converts no files, follows a renamed directory as Git does by default and
 * merges text line by line, so that two sides of a line stay a conflict.
 *
 * @type {GitConfigPair[]}
 */
export const SAME_CANDIDATE = [
  ['core.hooksPath', '/dev/null'],
  ['commit.cleanup', 'default'],
  ['merge.renormalize', 'false'],
  ['merge.directoryRenames', 'conflict'],
  ['merge.default', 'text'],
];
