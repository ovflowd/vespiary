/**
 * Where the history that a review or the Changes tab reads is cut, and whether
 * it may be: a cut moves what commits are compared from.
 */
import { join } from 'node:path';

import { readTextFile } from '#core/fs.mjs';

/** @import { Source } from './verified-repo.mjs' */

/**
 * @param {string} gitDir - A shared Git folder
 * @param {string} id - A commit where its history is cut
 * @returns {string} Why nothing is read from there
 */
export const cutMessage = (gitDir, id) =>
  `the history in ${gitDir} is cut at commit ${id}, so changes could go unseen. Give it its full history (git fetch --unshallow), then request a new review`;

/**
 * Where the history of the source is cut. A cut counts only where a parent is
 * not there, or one that was added would hide history that is.
 *
 * @param {Source} source - The jobs' objects
 * @param {string} gitDir - The source's shared Git folder
 * @returns {Promise<{ id: string, absent: string[] }[]>} Each boundary and the
 * parents it lacks
 */
export const cuts = async (source, gitDir) => {
  const listed = await readTextFile(join(gitDir, 'shallow'));
  const found = await source.types(listed?.match(/^[a-f0-9]+$/gm) ?? []);
  if (!found.size) {
    return [];
  }
  const out = await source.git(
    [
      'rev-list',
      '--no-walk',
      '--no-commit-header',
      '--format=%H %P',
      '--stdin',
    ],
    `${[...found.keys()].join('\n')}\n`
  );
  const boundaries = out
    .split('\n')
    .filter(Boolean)
    .map(line => line.trim().split(' '));
  const there = await source.types(
    boundaries.flatMap(([, ...parents]) => parents)
  );

  return boundaries
    .map(([id, ...parents]) => ({
      id,
      absent: parents.filter(parent => !there.has(parent)),
    }))
    .filter(({ absent }) => absent.length);
};

/**
 * A cut of history moves what commits are compared from. So none may end the
 * history that is read, except where the history of the target ends there too,
 * as in a shallow clone.
 *
 * @param {Pick<Source, 'git' | 'types'>} copy - Git in a copy with all history
 * of these commits
 * @param {string[]} boundaries - Where its history is cut
 * @param {string[]} read - Commits whose history is read
 * @param {string[]} whole - The commits whose history may end at a cut
 * @returns {Promise<string | undefined>} A boundary that only the others reach
 */
export const strayCut = async (copy, boundaries, read, whole) => {
  if (!boundaries.length) {
    return;
  }
  const there = await copy.types([...read, ...whole]);
  /**
   * The whole walk, with no `^` revision: with one Git stops early, where the
   * commit dates, which an author chooses, tell it to.
   *
   * @param {string[]} from - Where to walk from
   * @returns {Promise<Set<string>>} The commits without parents that it leads
   * to, so every boundary it reaches
   */
  const reachedBy = async from => {
    const tips = from.filter(id => there.has(id));
    if (!tips.length) {
      return new Set();
    }
    const out = await copy.git(
      ['rev-list', '--max-parents=0', '--stdin'],
      `${tips.join('\n')}\n`
    );

    return new Set(out.split('\n'));
  };
  const reached = await reachedBy(read);
  const held = boundaries.filter(id => reached.has(id));
  if (!held.length) {
    return;
  }
  const allowed = await reachedBy(whole);

  return held.find(id => !allowed.has(id));
};
