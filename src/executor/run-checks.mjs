import { EXIT_CANNOT_START } from '#core/constants.mjs';

import { checkCommand } from './check-command.mjs';
import { checkProblem } from './check-problem.mjs';
import { metFullDisk } from './failure-kind.mjs';
import { runProof } from './run-proof.mjs';

/** @import { AgentIo, ChildExit, Supervisor, WrapperRun } from './types.d.ts' */

/** Runs checks with setup privileges and without a provider process.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {Pick<AgentIo,'output'|'collector'>} io - Job log, and where the wrapper notes its errors
 * @returns {Promise<ChildExit>}
 * The failed command outcome, or a successful empty outcome with no checks.
 */
export async function runChecks(run, supervisor, { output, collector }) {
  const { spec } = run;
  if (spec.queueIntegration) {
    return { code: 0, signal: null, spawnError: null };
  }
  if (spec.proof) {
    return runProof(run, supervisor, { output, collector });
  }
  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  run.mergeReport = [];
  run.checkProblems = [];
  const timer = setTimeout(() => supervisor.stop('timeout'), spec.timeoutMs);
  try {
    for (const [index, argv] of (spec.checks ?? []).entries()) {
      const { exit: ended, report } = await checkCommand(
        { run, supervisor, output },
        index,
        Boolean(spec.readers && !spec.checkBase)
      );
      exit = ended;
      const problem = await checkProblem(argv, exit, report.ends(), {
        cwd: spec.cwd,
        root: spec.workspaceRoot ?? spec.cwd,
      });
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
