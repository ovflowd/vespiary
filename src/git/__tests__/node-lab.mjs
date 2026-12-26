/** @import { Paths } from '#core/types.d.ts' */
/** @import { FinalizeResult } from '#executor/types.d.ts' */

import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { gitEnv } from '#executor/git.mjs';
import { createWorkspaceManager } from '#executor/workspace.mjs';
import { useTestJail } from '#test/git-jail.mjs';

/** @import { TestContext } from 'node:test' */
/** @import {GitConfigPair} from '#executor/types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {Lab} from '../queue/__tests__/queue-lab.mjs' */

/** The home of a daemon's user, with Git settings of its own.
 * @param {string} home - Where
 * @param {Record<string,string>} files - Its files. One whose name starts with `bin/` or `hooks/` is a program
 * @returns {Promise<string>} The home */
async function userHome(home, files) {
  await mkdir(home, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const file = join(home, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text.replaceAll('$HOME', home));
    if (/^(?:bin|hooks)\//.test(name)) {
      await chmod(file, 0o755);
    }
  }
  return home;
}

/** A node as the executor runs on it: a home of Vespiary, a daemon whose user
 * has a home and Git settings of its own, the shared clone and a checkout for
 * each job, and the commit at the end.
 * @param {Lab} repo - Queue and remote
 * @param {TestContext} test - Forgets the sandbox
 * @param {{name:string,files?:Record<string,string>,isolated?:boolean}} node - Its name, the files in the home of its user, and whether jobs have a user of their own
 * @returns {Promise<{ user: string; paths: Paths; build: (job: Job, signing?: string[][]) => Promise<{ result: FinalizeResult; from: string; }>; }>}
 */
export async function daemon(repo, test, { name, files = {}, isolated }) {
  const { t, p } = repo;
  const user = await userHome(join(t.paths.home, 'users', name), files);
  const paths = createPaths(join(t.paths.home, 'nodes', name));
  await mkdir(paths.home, { recursive: true });
  if (isolated) {
    await useTestJail(paths);
    test.after(() => dropJail(paths));
    repo.hooks.sandboxed = true;
  }
  const env = gitEnv({ PATH: process.env.PATH, HOME: user, TMPDIR: user });
  const manager = createWorkspaceManager({
    paths,
    env,
    log: createLogger({ level: 'silent' }),
    isolated,
  });
  /** @param {Job} job - Candidate
   * @param {string[][]} [signing] - Settings that sign its commits
   * @returns {Promise<{ result: FinalizeResult; from: string; }>}
   */
  const build = async (job, signing) => {
    const workspace = await manager.prepare(job, p);
    const result = await manager.finalize({
      workspace,
      job,
      push: false,
      // What the executor takes from the project's profile.
      gitUser: { name: 'Author', email: 'author@example.org' },
      signing: /** @type {GitConfigPair[] | null} */ (signing ?? null),
      pushEnv: {},
    });
    return { result, from: String(workspace.commonDir) };
  };
  return { user, paths, build };
}
