import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { dropJail, jailProblem, useJail } from '#executor/git-jail/index.mjs';

import { namespaceProblem } from './bubblewrap.mjs';
import { mockScratchParents } from './scratch-parents.mjs';

/** @import { Paths } from '#core/types.d.ts' */

mockScratchParents();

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
    const reason = namespaceProblem();
    if (reason) {
      return reason;
    }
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
  const script = await readFile(new URL('./git-jail.sh', import.meta.url));
  await writeFile(program, script, { mode: 0o700 });
  useJail(paths, program);
};
