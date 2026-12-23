import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { dropJail, jailProblem, useJail } from '#executor/git-jail.mjs';

/** @import { Paths } from '#core/types.d.ts' */

/**
 * Stands in for bubblewrap: runs the command in its folder, with nothing around
 * it. macOS has no timeout(1) either.
 */
const NO_SANDBOX = `#!/bin/sh
cwd=/
while [ "$1" != -- ]; do
  if [ "$1" = --chdir ]; then cwd=$2; fi
  shift
done
shift
if [ "$1" = timeout ]; then shift 4; fi
cd "$cwd" && exec "$@"
`;

/** @type {Promise<string | null> | undefined} */
let problem;

/**
 * Why bubblewrap cannot run Git on this machine. Hosted runners allow no user
 * namespaces.
 *
 * @param {Paths} paths - A disposable home
 * @returns {Promise<string | null>} The reason, or null where it works
 */
export const sandboxProblem = paths => {
  problem ??= (async () => {
    useJail(paths);
    const found = await jailProblem(paths);
    dropJail(paths);
    return found;
  })();
  return problem;
};

/**
 * Turns the Git jail on for a home, with a stand-in on machines where
 * bubblewrap does not work. Tests about the jail itself skip there instead.
 *
 * @param {Paths} paths - A disposable home
 * @returns {Promise<void>}
 */
export const useTestJail = async paths => {
  const missing = await sandboxProblem(paths);
  if (!missing) {
    useJail(paths);
    return;
  }
  const program = join(paths.home, 'no-sandbox');
  await mkdir(paths.home, { recursive: true });
  await writeFile(program, NO_SANDBOX, { mode: 0o700 });
  useJail(paths, program);
};
