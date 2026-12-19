import { reviewInvocation } from './review-install.mjs';
import { sandboxedCommand } from './sandbox-probe.mjs';

/**
 * @import { LaunchSpec, WrapperRun } from './types.d.ts'
 */

/**
 * What a launch's setup step runs: its own command with only the variables the
 * launch allows, or the private-export install of a review, and in a review
 * always under bubblewrap with only its scratch writable.
 *
 * @param {WrapperRun} run - The launch
 * @param {NonNullable<LaunchSpec['setup']>} setup - The setup step
 * @returns {Promise<{ command: string, args: string[], env: Record<string, string> }>} The command, its arguments and environment
 */
export const setupInvocation = async (run, setup) => {
  /** @type {{ command: string, args: string[], env: Record<string, string> }} */
  let invocation = {
    command: '/bin/sh',
    args: ['-c', setup.command],
    env: Object.fromEntries(
      Object.entries(run.env).filter(([name]) => setup.env.includes(name))
    ),
  };
  if (setup.reviewInstall) {
    invocation = await reviewInvocation(
      run.spec.cwd,
      run.files.scratch,
      run.env.PATH ?? '',
      Boolean(run.spec.review)
    );
  }

  if (!run.spec.review) {
    return invocation;
  }

  const boxed = await sandboxedCommand(
    [run.files.scratch],
    invocation,
    run.env
  );

  return { ...invocation, ...boxed };
};
