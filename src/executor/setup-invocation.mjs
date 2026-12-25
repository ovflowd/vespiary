import { join } from 'node:path';

import { checkEnvironment } from './check-environment.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';
import { setupHome } from './review-home.mjs';
import { reviewInvocation } from './review-install.mjs';
import { sandboxedCommand } from './sandbox-probe.mjs';

/**
 * @import { LaunchSpec, WrapperRun } from './types.d.ts'
 */

/**
 * The first process of a review's setup, which waits for the command. Once it
 * ends, the kernel ends all the others in its namespace, and only then does
 * Bubblewrap return, so nothing of setup is left to write into the export.
 */
const FIRST = Object.freeze(['/bin/sh', '-c', '"$@"; exit $?', 'sh']);

/**
 * What a launch's setup step runs: its own command with only the variables the
 * launch allows, or the private-export install of a review, and in a review
 * always under bubblewrap with only the export and a home of its own writable.
 *
 * @param {WrapperRun} run - The launch
 * @param {NonNullable<LaunchSpec['setup']>} setup - The setup step
 * @returns {Promise<{ command: string, args: string[], env: Record<string, string> }>} The command, its arguments and environment
 */
export const setupInvocation = async (run, setup) => {
  const shell = { command: '/bin/sh', args: ['-c', setup.command] };
  if (!run.spec.review && !setup.reviewInstall) {
    return {
      ...shell,
      env: checkEnvironment(run, setup.env, run.spec.workspaceRoot),
    };
  }

  /** @type {{ command: string, args: string[], env: Record<string, string> }} */
  let invocation = {
    ...shell,
    env: Object.fromEntries(
      Object.entries(run.env).filter(([name]) => setup.env.includes(name))
    ),
  };
  let home = run.files.scratch;
  if (run.spec.review) {
    home = await setupHome(run);
    Object.assign(invocation.env, {
      HOME: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
    });
    delete invocation.env.XDG_RUNTIME_DIR;
  }
  if (setup.reviewInstall) {
    invocation = await reviewInvocation(
      run.spec.cwd,
      home,
      run.env.PATH ?? '',
      Boolean(run.spec.review)
    );
  }

  Object.assign(
    invocation.env,
    gitConfigEnv(workspaceConfig(run.spec.workspaceRoot))
  );
  if (!run.spec.review) {
    return invocation;
  }

  const [command, ...args] = FIRST;
  const boxed = await sandboxedCommand(
    [join(run.files.scratch, 'export'), home],
    { command, args: [...args, invocation.command, ...invocation.args] },
    run.env,
    { hidden: run.hidden }
  );

  return { ...invocation, ...boxed, args: ['--as-pid-1', ...boxed.args] };
};
