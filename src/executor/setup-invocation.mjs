import { mkdir } from 'node:fs/promises';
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
  let home = run.env.TMPDIR ?? run.files.scratch;
  if (run.spec.review) {
    home = await setupHome(run);
  }
  if (setup.reviewInstall) {
    invocation = await reviewInvocation(
      run.spec.cwd,
      home,
      run.env.PATH ?? '',
      Boolean(run.spec.review)
    );
  } else if (run.spec.review) {
    const store = join(home, '.pnpm-store');
    const runtime = join(home, 'run');
    await mkdir(runtime, { mode: 0o700 });
    Object.assign(invocation.env, {
      HOME: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_RUNTIME_DIR: runtime,
      // pnpm 10 and earlier use npm_config_; newer versions use pnpm_config_.
      // Pin the store even if the project config selects a shared path.
      npm_config_store_dir: store,
      pnpm_config_store_dir: store,
    });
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
    { hidden: run.hidden, tempRoot: home }
  );

  return { ...invocation, ...boxed, args: ['--as-pid-1', ...boxed.args] };
};
