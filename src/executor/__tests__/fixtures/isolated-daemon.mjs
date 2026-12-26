/** @import {Job, Project} from '#services/types.d.ts' */
/**
 * What the daemon does to prepare jobs, with the umask its system unit sets.
 * The test runner has another one.
 *
 * Arguments: Vespiary's home, the home of the daemon's user, and the jobs as
 * JSON. Prints what became of each.
 */
import { createLogger } from '#core/logger.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { chmodNoFollow } from '#executor/files.mjs';
import { useJail } from '#executor/git-jail/index.mjs';
import { gitEnv } from '#executor/git.mjs';
import { createWorkspaceManager } from '#executor/workspace.mjs';
import { mockScratchParents } from '#test/scratch-parents.mjs';

mockScratchParents();

process.umask(0o007);
const [home = '', user = '', input = '[]'] = process.argv.slice(2);
const paths = createPaths(home);
await ensureHomeDirs(paths);
for (const dir of [paths.home, paths.reposDir, paths.worktreesDir]) {
  await chmodNoFollow(dir, 0o710);
}

// The test's own bubblewrap, which runs the real one.
useJail(paths, `${user}/bin/bwrap`);
const manager = createWorkspaceManager({
  paths,
  env: gitEnv({ PATH: process.env.PATH, HOME: user }),
  log: createLogger({ level: 'silent' }),
  isolated: true,
});
/** @type {{ job: Job, project: Project, auth?: Record<string, string> }[]} */
const jobs = JSON.parse(input);
const results = await Promise.allSettled(
  jobs.map(({ job, project, auth }) => manager.prepare(job, project, auth))
);
process.stdout.write(
  JSON.stringify(
    results.map(result =>
      result.status === 'fulfilled'
        ? { workspace: result.value }
        : { error: String(result.reason) }
    )
  )
);
