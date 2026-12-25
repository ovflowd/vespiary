/**
 * Puts the checkout of a job on a branch. Its index and its files stay as they
 * are, and Git is not needed for it.
 */
import { join } from 'node:path';

/** @import { JailPlace } from '../types.d.ts' */

/**
 * A job can put a link in the place of the checkout's Git folder, or into it. So
 * the shell goes into the folder, looks where it is, and stays there. HEAD is a
 * new file that takes the place of what is there. The job does not run now, so a
 * lock is left from before.
 */
const TO_BRANCH = `cd "$GIT_DIR" || exit 1
if test "$(pwd -P)" != "$GIT_DIR"; then echo "$GIT_DIR is a link" >&2; exit 1; fi
at=$(cat gitdir) || exit 1
if test "$(realpath -ms -- "$at")" != "$2"; then echo "$GIT_DIR is the Git folder of another checkout" >&2; exit 1; fi
rm -f HEAD.lock && (set -C; printf 'ref: %s\\n' "$1" >HEAD.lock) && mv -fT HEAD.lock HEAD`;

/**
 * What puts a checkout on a branch, for `git symbolic-ref HEAD <branch>` there.
 *
 * @param {{ common: string, gitDir: string, tree?: string }} at - The shared Git
 * folder, the checkout's own, and the checkout
 * @param {string} ref - The branch's full name
 * @returns {JailPlace} The program, and what it sees. That is the list of
 * checkouts, so a link leads to nothing outside of it
 */
export const toBranch = ({ common, gitDir, tree }, ref) => ({
  argv: ['/bin/sh', '-c', TO_BRANCH, 'sh', ref, `${tree}/.git`],
  env: { GIT_DIR: gitDir },
  cwd: '/tmp',
  own: [join(common, 'worktrees')],
});
