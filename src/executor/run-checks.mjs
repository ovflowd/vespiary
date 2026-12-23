import { EXIT_CANNOT_START } from '#core/constants.mjs';

import { checkOutput } from './check-output.mjs';
import { checkProblem } from './check-problem.mjs';
import { metFullDisk } from './failure-kind.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';

/** @import { AgentIo, ChildExit, Supervisor, WrapperRun } from './types.d.ts' */

/** @param {WrapperRun} run - Launch
 * @returns {Record<string,string>} What a check may see of the job's environment */
const checkEnv = ({ env, spec }) => ({
  ...Object.fromEntries(
    Object.entries(env).filter(([name]) => spec.checksEnv?.includes(name))
  ),
  ...gitConfigEnv(workspaceConfig(spec.workspaceRoot)),
});

/** Runs checks with setup privileges and without a provider process.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {Pick<AgentIo,'output'|'collector'>} io - Job log, and where the wrapper notes its errors */
export async function runChecks(run, supervisor, { output, collector }) {
  const { spec } = run;
  if (spec.queueIntegration) {
    return { code: 0, signal: null, spawnError: null };
  }
  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  run.mergeReport = [];
  run.checkProblems = [];
  const timer = setTimeout(() => supervisor.stop('timeout'), spec.timeoutMs);
  try {
    for (const [command, ...args] of spec.checks ?? []) {
      const report = checkOutput();
      output.write(`${JSON.stringify([command, ...args])}\n`);
      exit = await supervisor.run(
        command,
        args,
        {
          cwd: spec.cwd,
          env: checkEnv(run),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        child => {
          child.stdout?.on('data', report.output);
          child.stderr?.on('data', report.error);
          for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', chunk => output.write(chunk));
          }
        }
      );
      const problem = await checkProblem(
        [command, ...args],
        exit,
        report.ends(),
        { cwd: spec.cwd, root: spec.workspaceRoot ?? spec.cwd }
      );
      const code = problem ? EXIT_CANNOT_START : exit.code;
      if (code === null || supervisor.reason !== 'exit') {
        break;
      }
      let full = false;
      if (code !== 0) {
        full = await metFullDisk(report.ends(), [spec.cwd, run.files.scratch]);
      }
      if (full) {
        collector.noteError('ENOSPC: no space left on device');
        break;
      }
      run.mergeReport.push(report.result(code));
      run.checkProblems.push(problem ?? '');
      if (problem) {
        output.write(`[vespiary] ${problem}\n`);
      }
      exit = { code: 0, signal: null, spawnError: null };
    }
  } finally {
    clearTimeout(timer);
  }
  return exit;
}
