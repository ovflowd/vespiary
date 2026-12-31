import { hash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { scrubText } from '#core/scrub.mjs';

import { checkEnvironment } from './check-environment.mjs';
import { XML_LIMIT, compactTests, failuresOf } from './check-evidence.mjs';
import { checkOutput } from './check-output.mjs';
import { evidenceOf, judgeTests, readTests } from './check-report.mjs';
import { seenTests } from './seen-tests.mjs';
import { checkoutProbe } from './workspace-context.mjs';

/** @import {WrapperRun,Supervisor,AgentIo} from './types.d.ts' */
/** @import {CheckRun} from './check-report.mjs' */
/** @typedef {{run:WrapperRun,supervisor:Supervisor,output:AgentIo['output'],gateRound?:number}} Context */

/** Read a path query under the wrapper's supervisor.
 * @param {Context} ctx - Same identity and environment as the checks
 * @param {string[]} args - Fixed Git arguments
 * @returns {Promise<string[]|undefined>} Listed paths, unless the list is partial */
export async function gitPaths({ run, supervisor }, args) {
  const { spec } = run;
  const env = checkEnvironment(
    run,
    spec.gate?.env ?? spec.checksEnv ?? [],
    spec.workspaceRoot
  );
  const query = checkoutProbe(args, env);
  let paths = '';
  const result = await supervisor.run(
    query.command,
    query.args,
    {
      cwd: spec.workspaceRoot,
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
  return paths.split('\0').filter(Boolean);
}

/** Only fixed Git arguments, the launch's pinned base and report paths reach
 * the command.
 * @param {Context} ctx - Launch
 * @param {string[]} [tests] - Test files that have to be unchanged for a rerun
 * @returns {Promise<string[]|undefined>} Changed paths relative to the check,
 * with every listed test file the base does not have */
export async function changedFiles(ctx, tests = []) {
  const {
    spec: { workspaceRoot: root, checkBase: base, cwd },
  } = ctx.run;
  if (!root || !base) {
    return;
  }
  /** @param {string} path - As Git lists it
   * @returns {string} As the report names it */
  const local = path =>
    relative(cwd, resolve(root, path)).replaceAll('\\', '/');
  const changed = await gitPaths(ctx, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    '--',
  ]);
  const added = await gitPaths(ctx, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);
  if (!changed || !added) {
    return;
  }
  const paths = [...changed, ...added].map(local);
  if (!tests.length) {
    return paths;
  }
  // An ignored or generated file shows in neither list above.
  const listed = await gitPaths(ctx, [
    'ls-tree',
    '-r',
    '--name-only',
    '-z',
    base,
    '--',
    ...tests.map(file => relative(root, resolve(cwd, file))),
  ]);
  if (!listed) {
    return;
  }
  const tracked = new Set(listed.map(local));
  return [...paths, ...tests.filter(file => !tracked.has(file))];
}

/** Bound both the diagnostic tail and the XML input.
 * @param {Context} ctx - Launch
 * @param {boolean} reader - Whether to collect a report
 * @returns {{report:ReturnType<typeof checkOutput>,seen?:ReturnType<typeof seenTests>,capture:(child:ChildProcess)=>void,end:()=>{tail:string,cut:boolean,xml:string,oversize:boolean}}} Output handlers */
function captureOutput({ run, output }, reader) {
  const { spec } = run;
  const report = checkOutput();
  const seen = reader ? undefined : seenTests(run.seenMs);
  const limit = XML_LIMIT;
  let tail = '';
  let cut = false;
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  /** @param {ChildProcess} child - Started check */
  const capture = child => {
    child.stdout?.on('data', report.output);
    child.stderr?.on('data', report.error);
    if (seen) {
      child.stdout?.on('data', seen.output);
      child.stderr?.on('data', seen.error);
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (/** @type {Buffer} */ chunk) => {
        if (
          reader &&
          stream === child.stdout &&
          (bytes += chunk.length) <= limit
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
    seen,
    /** @returns {{tail:string,cut:boolean,xml:string,oversize:boolean}} Complete output or empty XML on overflow */
    end: () => ({
      tail,
      cut,
      oversize: bytes > limit,
      xml: bytes <= limit ? Buffer.concat(chunks).toString() : '',
    }),
  };
}
/** @import { ChildProcess } from 'node:child_process' */
/** @import { ChildExit } from './types.d.ts' */
/** @import { Tests } from './check-report.mjs' */
/** @import { Slow } from './check-evidence.mjs' */
/** @typedef {{record:CheckRun,exit:ChildExit,report:ReturnType<typeof checkOutput>,tail:string,cut:boolean}} Attempt */

/** @param {CheckRun} record - Check evidence
 * @param {ChildExit} result - Process outcome
 * @param {Supervisor} supervisor - Run controls
 * @returns {string} Reason for the failure */
export function checkOutcome(record, result, supervisor) {
  return record.state === 'blocked'
    ? 'new failure or incomplete test report'
    : String(
        result.spawnError ?? result.code ?? result.signal ?? supervisor.reason
      );
}

/** @param {CheckRun[]} runs - Attempts of the job
 * @returns {boolean} Whether the wrapper's status has room for them */
const fits = runs => Buffer.byteLength(JSON.stringify(runs)) <= 950000;

/** @param {CheckRun[]} runs - Attempts of the job, which lose what was seen if they do not fit
 * @returns {boolean} Whether they fit now */
function fitsWithoutSeen(runs) {
  if (fits(runs)) {
    return true;
  }
  for (const run of runs) {
    delete run.seen;
  }
  return fits(runs);
}

/** What was only seen gives way first, that of every attempt, and then the times.
 * Both leave the reports that decide alone.
 * @param {CheckRun[]} runs - Attempts of the job
 * @returns {boolean} Whether they fit, maybe without the slow tests */
function fitted(runs) {
  if (fitsWithoutSeen(runs)) {
    return true;
  }
  if (!runs.some(run => run.slow)) {
    return false;
  }
  for (const run of runs) {
    delete run.slow;
  }
  return fits(runs);
}

/** Keep what the report of a run says, or all of it is left out.
 * @param {CheckRun[]} runs - Earlier attempts
 * @param {CheckRun} record - This one
 * @param {{xml:string,oversize:boolean}} output - Its report
 * @param {{reader:'node'|'junit',place:Parameters<typeof readTests>[3]}} how - Format and context */
function keepReport(runs, record, { xml, oversize }, { reader, place }) {
  /** @type {Slow} */
  let slow = [];
  const tests = readTests(xml, reader, record.code, {
    ...place,
    /** A result count overflow uses the same fallback as a byte overflow. */
    overLimit: () => {
      record.oversize = true;
    },
    /** @param {Slow} found - Slowest tests */
    slow: found => {
      slow = found;
    },
  });
  record.compact = tests && compactTests(tests);
  if (record.compact && slow.length) {
    record.slow = slow;
  }
  // Too big to keep is not the same as a report that nobody can read.
  if (!fitted([...runs, record]) || oversize) {
    delete record.compact;
    delete record.slow;
    record.oversize = true;
  }
}

/** Measure every attempt, keeping legacy fingerprints independent of timings.
 * @param {Context} ctx - Launch and streams
 * @param {number} index - Command position
 * @param {boolean} target - Before the agent, or a target check job
 * @returns {Promise<Attempt>} Result and diagnostics
 */
async function execute(ctx, index, target) {
  const { run, supervisor, output, gateRound } = ctx;
  const { spec } = run;
  const { argv, reader, env } = commandInputs(run, index);
  const [command, ...args] = argv;
  const { capture, report, seen, end } = captureOutput(ctx, Boolean(reader));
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
  // Reading along is no part of the check, and only its end can wait for it.
  const tookMs = performance.now() - start - (seen?.heldUpMs() ?? 0);
  /** @param {string} value - Whole diagnostic
   * @returns {string} Masked text */
  const mask = value =>
    scrubText(run.mask.mask(value), Infinity, run.env.VESPIARY_TOKEN);
  /** @type {CheckRun} */
  const record = {
    index,
    gateRound,
    base: spec.checkBase,
    commandId: hash('sha256', JSON.stringify(argv)),
    command: mask(JSON.stringify(argv)).slice(0, 250),
    durationMs: Math.max(0, Math.round(tookMs)),
    code: exit.code,
    reason: stopReason(supervisor, exit),
  };
  const runs = (run.checkRuns ??= []);
  const { xml, tail, cut, oversize } = end();
  if (reader && record.reason === 'exit') {
    const place = { cwd: spec.cwd, mask, tmp: env.TMPDIR };
    keepReport(runs, record, { xml, oversize }, { reader, place });
  }
  if (seen && record.reason === 'exit') {
    record.seen = seen.end(record.code, { cwd: spec.cwd, mask });
    fitsWithoutSeen([...runs, record]);
  }
  run.seenMs = (run.seenMs ?? 0) + (seen?.spentMs() ?? 0);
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
  const prior = spec.targetRuns?.find(r => r.index === index);
  const base = evidenceOf(prior);
  // With nothing to compare, the exit code and the output decide as before.
  if (target || !base || first.record.oversize) {
    return { ...first, known: [] };
  }
  const tests = first.record.compact;
  const failed = tests ? failuresOf(tests) : [];
  let changed;
  if (failed.length) {
    changed = await changedFiles(ctx, [...new Set(failed.map(t => t.file))]);
  }
  let verdict = judgeTests(base, tests, undefined, changed);
  first.record.state = verdict.state;
  if (verdict.state !== 'retry') {
    return { ...first, known: verdict.known };
  }
  const retry = await execute(ctx, index, false);
  verdict = judgeTests(base, tests, retry.record.compact, changed);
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
