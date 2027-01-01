/**
 * The user reviews are to run as, so that no other job can reach them. An
 * admin creates it. Until then nothing is installed or checked for it, and no
 * review runs as it yet.
 */
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

import { runCommand } from '#core/process.mjs';

import { REVIEW_SHOWN, REVIEW_USER } from './constants.mjs';

/**
 * @typedef {object} ReviewUser
 * @property {number} uid - Its id
 * @property {number} gid - Its primary group
 * @property {number | null} ownGid - The group of its name, if there is one
 */

/**
 * @param {string} database - `passwd` or `group`
 * @param {string} name - The entry
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<string[] | null>} Its fields, or null when there is none
 */
const entryOf = async (database, name, env) => {
  const result = await runCommand('getent', [database, name], { env });

  return result.code === 0 ? result.stdout.trim().split(':') : null;
};

/**
 * @param {NodeJS.ProcessEnv} env - The environment getent runs in
 * @returns {Promise<ReviewUser | null>} The account, or null when nobody made
 * it
 */
export const lookupReviewUser = async env => {
  const account = await entryOf('passwd', REVIEW_USER, env);
  const [, , uid, gid] = account ?? [];
  if (!uid || !gid) {
    return null;
  }

  const group = await entryOf('group', REVIEW_USER, env);
  const ownGid = group?.[2] ? Number(group[2]) : null;

  return { uid: Number(uid), gid: Number(gid), ownGid };
};

/**
 * A review user that shares a user or a group with somebody it has to be kept
 * from would separate nothing.
 *
 * @param {ReviewUser} review - The account
 * @param {{ daemonUid: number | null, daemonGid: number, agentUid: number |
 * null, agentGroups: number[] }} others - Who it has to differ from, and every
 * group of the agent user
 * @returns {string | null} What is wrong with it, or null
 */
export const reviewUserProblem = (review, others) => {
  const { uid, gid, ownGid } = review;
  if (uid === 0) {
    return `${REVIEW_USER} is root`;
  }

  if (uid === others.daemonUid || uid === others.agentUid) {
    return `${REVIEW_USER} has the uid of the daemon or of the agent user`;
  }

  if (gid !== ownGid || gid === others.daemonGid) {
    return `${REVIEW_USER} needs a group of its own: its primary group must be the group ${REVIEW_USER}, not the daemon's`;
  }

  if (others.agentGroups.length === 0) {
    return 'the groups of the agent user cannot be read';
  }

  return others.agentGroups.includes(gid)
    ? `the agent user is in the group ${REVIEW_USER}, so its jobs could open what only a review may: take it out of that group`
    : null;
};

/**
 * @param {string} path - A file or folder
 * @returns {Promise<string>} Where it leads, or itself when that is unknown
 */
const leadsTo = async path => {
  try {
    const real = await realpath(path);

    return real;
  } catch {
    return path;
  }
};

/**
 * @param {string} home - The data directory
 * @param {string} path - A program
 * @returns {boolean} Whether the program is in a part of the data directory
 * that the review unit leaves out
 */
const isLeftOut = (home, path) => {
  const inside = relative(home, path);
  const [first = ''] = inside.split(sep);

  return first !== '..' && !isAbsolute(inside) && !REVIEW_SHOWN.includes(first);
};

/**
 * The review unit shows only some folders of the data directory, so a program
 * anywhere else in it is not there to start.
 *
 * @param {string} home - The data directory
 * @param {string[]} paths - What the unit has to start
 * @returns {Promise<string | null>} The first that it would not find, or null
 */
export const hiddenFromReview = async (home, paths) => {
  const realHome = await leadsTo(home);
  for (const path of paths) {
    const real = await leadsTo(path);
    const lost = [path, real].find(
      candidate => isLeftOut(home, candidate) || isLeftOut(realHome, candidate)
    );
    if (lost) {
      return lost;
    }
  }

  return null;
};
