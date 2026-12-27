import { hash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { scrubText } from '#core/scrub.mjs';

import { checkEnvironment } from './check-environment.mjs';
import { checkOutput } from './check-output.mjs';
import { judgeTests, readTests } from './check-report.mjs';
import { checkoutProbe } from './workspace-context.mjs';

/** @import {WrapperRun,Supervisor,AgentIo} from './types.d.ts' */
/** @import {CheckRun} from './check-report.mjs' */
/** @typedef {{run:WrapperRun,supervisor:Supervisor,output:AgentIo['output']}} Context */

/** Only fixed Git arguments and the launch's pinned base reach the command.
 * @param {Context} ctx - Same identity and environment as the checks
 * @returns {Promise<string[]|undefined>} Changed paths relative to the check */
export async function changedFiles({ run, supervisor }) {
  const { spec } = run;
  const { workspaceRoot: root, checkBase: base } = spec;
  if (!root || !base) {
    return;
  }
  const env = checkEnvironment(
    run,
    spec.gate?.env ?? spec.checksEnv ?? [],
    root
  );
  let paths = '';
  for (const args of [
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-only',
      '-z',
      base,
      '--',
    ],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ]) {
    const query = checkoutProbe(args, env);
    const result = await supervisor.run(
      query.command,
      query.args,
      {
        cwd: root,
        env: query.env,
        privateFiles: !spec.shared,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
      child => {
        child.stdout?.setEncoding('utf8').on('data', chunk => {
          if (paths.length < 256000) {
            paths += chunk;
          }
        });
      }
    );
    if (
      result.code !== 0 ||
      supervisor.reason !== 'exit' ||
      paths.length >= 256000 ||
      paths.includes('\uFFFD')
    ) {
      return;
    }
  }
  return paths
    .split('\0')
    .filter(Boolean)
    .map(path => relative(spec.cwd, resolve(root, path)).replaceAll('\\', '/'));
}

/** Bound both the diagnostic tail and the XML input.
 * @param {Context} ctx - Launch
 * @param {boolean} reader - Whether to collect a report
 * @returns {{report:ReturnType<typeof checkOutput>,capture:(child:ChildProcess)=>void,end:()=>{tail:string,cut:boolean,xml:string}}} Output handlers */
function captureOutput({ run: { spec }, output }, reader) {
  const report = checkOutput();
  let tail = '';
  let cut = false;
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  /** @param {ChildProcess} child - Started check */
  const capture = child => {
    child.stdout?.on('data', report.output);
    child.stderr?.on('data', report.error);
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (/** @type {Buffer} */ chunk) => {
        if (
          reader &&
          stream === child.stdout &&
          (bytes += chunk.length) <= 4 * 1024 * 1024
        ) {
          chunks.push(chunk);
        }
        if (spec.gate) {
          const all = tail + chunk.toString();
          cut ||= all.length > 48 * 1024;
          tail = all.slice(-48 * 1024);
        }
        output.write(chunk);
      });
    }
  };
  return {
    capture,
    report,
    /** @returns {{tail:string,cut:boolean,xml:string}} Complete output or empty XML on overflow */
    end: () => ({
      tail,
      cut,
      xml: bytes <= 4 * 1024 * 1024 ? Buffer.concat(chunks).toString() : '',
    }),
  };
}
/** @import { ChildProcess } from 'node:child_process' */
/** @import { ChildExit } from './types.d.ts' */
/** @import { Tests } from './check-report.mjs' */
/** @typedef {{record:CheckRun,exit:ChildExit,report:ReturnType<typeof checkOutput>,tail:string,cut:boolean}} Attempt */

/** Measure every attempt, keeping legacy fingerprints independent of timings.
 * @param {Context} ctx - Launch and streams
 * @param {number} index - Command position
 * @param {boolean} target - Before the agent, or a target check job
 * @returns {Promise<Attempt>} Result and diagnostics
 */
async function execute({ run, supervisor, output }, index, target) {
  const { spec } = run;
  const { argv, reader, env } = commandInputs(run, index);
  const [command, ...args] = argv;
  const { capture, report, end } = captureOutput(
    { run, supervisor, output },
    Boolean(reader)
  );
  output.write(
    `${(spec.gate ? '[vespiary] gate ' : '') + JSON.stringify(argv)}\n`
  );
  const start = performance.now();
  const exit = await supervisor.run(
    command,
    args,
    {
      cwd: spec.cwd,
      env,
      privateFiles: !spec.shared,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
    capture
  );
  /** @param {string} value - Whole diagnostic
   * @returns {string} Masked text */
  const mask = value =>
    scrubText(run.mask.mask(value), Infinity, run.env.VESPIARY_TOKEN);
  /** @type {CheckRun} */
  const record = {
    index,
    base: spec.checkBase,
    commandId: hash('sha256', JSON.stringify(argv)),
    command: mask(JSON.stringify(argv)).slice(0, 250),
    durationMs: Math.round(performance.now() - start),
    code: exit.code,
    reason: stopReason(supervisor, exit),
  };
  const runs = (run.checkRuns ??= []);
  const { xml, tail, cut } = end();
  if (reader && record.reason === 'exit') {
    record.tests = readTests(xml, reader, exit.code, {
      cwd: spec.cwd,
      mask,
      tmp: env.TMPDIR,
    });
    if (Buffer.byteLength(JSON.stringify([...runs, record])) > 400000) {
      delete record.tests;
    }
  }
  if (target) {
    record.state = 'target';
  }
  runs.push(record);
  return { record, exit, report, tail, cut };
}

/** Run a check and at most one retry of the fixed argv.
 * @param {Context} ctx - Launch and streams
 * @param {number} index - Check position
 * @param {boolean} [target] - Gather evidence before the change
 * @returns {Promise<Attempt & {known:Tests}>} Final attempt and old failures */
export async function checkCommand(ctx, index, target = false) {
  const { spec } = ctx.run;
  const first = await execute(ctx, index, target);
  if (target || !spec.readers?.[index]) {
    return { ...first, known: [] };
  }
  const base = spec.targetRuns?.find(r => r.index === index)?.tests;
  const tests = first.record.tests;
  if (spec.gate && !spec.targetRuns && tests && first.exit.code === 0) {
    return { ...first, known: [] };
  }
  let changed;
  if (tests?.some(t => t.status === 'failed')) {
    changed = await changedFiles(ctx);
  }
  let verdict = judgeTests(base, tests, undefined, changed);
  first.record.state = verdict.state;
  if (verdict.state !== 'retry') {
    return { ...first, known: verdict.known };
  }
  const retry = await execute(ctx, index, false);
  verdict = judgeTests(base, tests, retry.record.tests, changed);
  retry.record.state = verdict.state === 'flaky' ? 'flaky' : 'blocked';
  return { ...retry, known: verdict.known };
}

/** @param {Supervisor} supervisor - Stop request
 * @param {ChildExit} exit - Child outcome
 * @returns {string} Reason the command ended */
function stopReason(supervisor, exit) {
  return supervisor.reason !== 'exit'
    ? supervisor.reason
    : (exit.signal ?? (exit.spawnError ? 'spawn-error' : 'exit'));
}

/** @param {WrapperRun} run - Current launch
 * @param {number} index - Check position
 * @returns {{argv:string[],reader:'node'|'junit'|null|undefined,env:Record<string,string>}} Fixed invocation */
function commandInputs(run, index) {
  const { spec } = run;
  const argv = (spec.checks ?? spec.gate?.commands ?? [])[index];

  const reader = (spec.readers ?? [])[index];

  const env = checkEnvironment(
    run,
    spec.gate?.env ?? spec.checksEnv ?? [],
    spec.gate?.root ?? spec.workspaceRoot
  );
  return { argv, reader, env };
}
