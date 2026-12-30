import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { MINUTE_MS } from '#core/constants.mjs';

import { changedFiles } from './check-command.mjs';
import { checkEnvironment } from './check-environment.mjs';
import { probesOf } from './check-probe.mjs';
import { judgeChange, runCheck } from './judge-probe.mjs';
import { PLACES_PER_JOB, placeOf } from './rule-proof.mjs';

/** @import { CheckRun } from './check-report.mjs' */
/** @import { Probe } from './check-probe.mjs' */
/** @import { Edit, Entry, Known, Launch } from './judge-probe.mjs' */
/** @import { ProofPlan, ProofResult } from './rule-proof.mjs' */
/** @import { AgentIo, ChildExit, Supervisor, WrapperRun } from './types.d.ts' */
/** @typedef {{end:number,graceMs:number,limit:(at:number)=>void}} Time */

/** A change can make a loop endless. The clean run says how long is normal. */
const SLOWER = 3;

/** Time kept for the run at the end, which decides whether anything counts. */
const LAST_RUN = 2;
const LAST_RUN_MS = 5000;

/** How often a run over its limit is ended. One that starts late ends too. */
const LIMIT_POLL_MS = 200;

/** Whether Node can still read a changed file. It does not run it.
 * @param {Launch} ctx - Launch
 * @param {string} path - The file
 * @returns {Promise<boolean>} False for a syntax error */
async function parses({ run, supervisor }, path) {
  const { spec } = run;
  const root = spec.workspaceRoot;
  const exit = await supervisor.run(process.execPath, ['--check', path], {
    cwd: root,
    env: checkEnvironment(run, spec.checksEnv ?? [], root),
    privateFiles: !spec.shared,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return exit.code === 0;
}

/** Change one file at a time and restore it before the next, also when the
 * reader stops early. Each file once, then other lines of the same files. A
 * change that Node cannot read is only named.
 * @param {Launch} ctx - Launch
 * @returns {AsyncGenerator<{probe:Probe,entry:Entry,edit?:Edit}>} Changes in place */
async function* changes(ctx) {
  const { plan, run } = ctx;
  const skip = new Set(plan.skip);
  /** @type {(Entry & {probes?:Probe[]})[]} */
  const open = [...plan.files];
  for (const { probes, ...entry } of open) {
    const { file } = entry;
    const path = join(String(run.spec.workspaceRoot), file);
    const raw = await readFile(path);
    const text = raw.toString();
    const left =
      probes ??
      probesOf(file, text, plan.seed).filter(
        (p, i, all) =>
          !skip.has(placeOf(p)) && all.findIndex(q => q.line === p.line) === i
      );
    if (!Buffer.from(text).equals(raw)) {
      continue;
    }
    const probe = left.shift();
    if (!probe) {
      continue;
    }
    const edit = {
      /** @returns {Promise<void>} Settles with the change in place */
      apply: () => writeFile(path, probe.source),
      /** @returns {Promise<void>} Settles with the file as it was */
      restore: () => writeFile(path, raw),
    };
    open.push({ ...entry, probes: left });
    try {
      await edit.apply();
      const valid = await parses(ctx, path);
      yield { probe, entry, edit: valid ? edit : undefined };
    } finally {
      await edit.restore();
    }
  }
}

/** @typedef {Pick<ProofResult,'caught'|'unnoticed'|'unclear'>} Found */

/** @param {Found} found - Changes so far
 * @param {number} needed - Probes asked for
 * @returns {'passed'|'paused'|undefined} Why the job ends here */
function reached({ caught, unnoticed, unclear }, needed) {
  if (caught.length >= needed) {
    return 'passed';
  }
  return caught.length + unnoticed.length + unclear.length >= PLACES_PER_JOB
    ? 'paused'
    : undefined;
}

/** Run the checks on the untouched target.
 * @param {Launch} ctx - Launch
 * @param {(file:string)=>string} local - Path as the checks name it
 * @returns {Promise<{runs:CheckRun[],tookMs:number,failed:string[],before?:string[]}>}
 * The evidence, the checks without a clean result, and the files that setup and
 * the checks leave changed. No list means that nothing can be proven */
async function runClean(ctx, local) {
  const { plan } = ctx;
  const started = Date.now();
  /** @type {CheckRun[]} */
  const runs = [];
  for (const index of plan.checks.keys()) {
    const record = await runCheck(ctx, index);
    runs.push(record);
    if (record.code === null) {
      break;
    }
  }
  const tookMs = Date.now() - started;
  const failed = plan.checks
    .filter((_, i) => !passed(ctx, i, runs[i]))
    .map(c => c.name);
  const before = await changedFiles(ctx);
  const touched = plan.files.some(f => before?.includes(local(f.file)));
  return { runs, tookMs, failed, before: touched ? undefined : before };
}

/** Whether a check gave a clean result.
 * @param {Launch} ctx - Launch
 * @param {number} index - The check
 * @param {CheckRun} [own] - Its run
 * @returns {boolean} False also when its report cannot be read */
const passed = ({ run }, index, own) =>
  own?.code === 0 && !(run.spec.readers?.[index] && !own.compact);

/** Run failed checks once more, as one chance failure would throw away hours.
 * @param {Launch} ctx - Launch
 * @param {string[]} names - Checks that failed
 * @returns {Promise<string[]>} Those that failed again */
async function failAgain(ctx, names) {
  const still = [];
  for (const [index, check] of ctx.plan.checks.entries()) {
    if (!names.includes(check.name)) {
      continue;
    }
    const record = await runCheck(ctx, index);
    if (!passed(ctx, index, record)) {
      still.push(check.name);
    }
  }
  return still;
}

/** @param {CheckRun[]} clean - Runs without a change
 * @param {Time} time - Limits of the job
 * @param {number} longest - Limit of one run
 * @returns {Known} What the job learns for judging changes */
const known = (clean, { end, limit }, longest) => ({
  clean,
  works: new Set(),
  fails: new Set(),
  /** @template T
   * @param {()=>Promise<T>} work - Runs with a change
   * @returns {Promise<T>} Its result, in time or cut short */
  within: async work => {
    limit(Math.min(Date.now() + longest, end));
    const result = await work();
    limit(end);
    return result;
  },
});

/** Try changes until the job has to end.
 * @param {Launch} ctx - Launch
 * @param {Known} learned - Clean runs, and what the job learns
 * @param {{over:()=>boolean,left:(file:string)=>Promise<boolean>}} watch - Whether the time is up, and whether a change left other files behind
 * @returns {Promise<Found & Pick<ProofResult,'state'|'missed'|'failed'>>} What it found */
async function tryChanges(ctx, learned, { over, left }) {
  const { plan, output } = ctx;
  /** @type {Found} */
  const found = { caught: [], unnoticed: [], unclear: [] };
  for await (const { probe, entry, edit } of changes(ctx)) {
    const { source: _source, ...change } = probe;
    /** @type {Awaited<ReturnType<typeof judgeChange>>} */
    let verdict = { outcome: 'quiet' };
    if (edit) {
      verdict = await judgeChange({ ...ctx, ...learned, ...edit }, entry);
    }
    const { outcome, check = '' } = verdict;
    output.write(
      `[vespiary] probe ${probe.file}:${probe.line} ${probe.from} to ${probe.to}: ${outcome} ${check}\n`
    );
    if (outcome === 'missed') {
      const missed = { ...change, checks: [check] };
      return { ...found, state: 'missed', missed };
    }
    if (outcome === 'unclean') {
      return { ...found, state: 'unclean', failed: [check] };
    }
    const more = await left(probe.file);
    // The next job tries a change again that this one did not finish.
    if (over()) {
      return { ...found, state: 'paused' };
    }
    // What a changed module left behind would fail the next checks as well.
    if (more || outcome === 'quiet') {
      found.unnoticed.push(change);
    } else {
      found[outcome === 'caught' ? 'caught' : 'unclear'].push(change);
    }
    const state = more ? 'leftover' : reached(found, plan.needed);
    if (state) {
      return { ...found, state };
    }
  }
  return { ...found, state: over() || plan.more ? 'paused' : 'short' };
}

/** @param {Launch} ctx - Launch
 * @param {Time} time - The one time limit, and how to end a run earlier
 * @returns {Promise<ProofResult>} What this job found */
async function prove(ctx, { end, graceMs, limit }) {
  const { run, plan, supervisor } = ctx;
  const root = String(run.spec.workspaceRoot);
  /** @type {ProofResult} */
  const nothing = { state: 'short', caught: [], unnoticed: [], unclear: [] };
  if (!plan.files.length) {
    return { ...nothing, state: plan.more ? 'paused' : 'short' };
  }
  /** @param {string} file - Repository path
   * @returns {string} As the check and Git's lists name it */
  const local = file => relative(run.spec.cwd, join(root, file));

  const { runs, tookMs, failed, before } = await runClean(ctx, local);
  if (failed.length || !before) {
    return Date.now() >= end
      ? { ...nothing, state: 'paused' }
      : { ...nothing, state: 'unclean', failed };
  }
  const last = end - LAST_RUN * tookMs - LAST_RUN_MS;
  limit(last);
  const time = { end: last, graceMs, limit };
  const learned = known(runs, time, SLOWER * tookMs + graceMs);
  const result = await tryChanges(ctx, learned, {
    /** @returns {boolean} Whether no more may run */
    over: () => Date.now() >= last || supervisor.reason !== 'exit',
    /** @param {string} file - Changed file
     * @returns {Promise<boolean>} Whether others changed too */
    left: async file => {
      const after = await changedFiles(ctx);
      const others = after?.filter(p => p !== local(file));
      return !isDeepStrictEqual(others, before);
    },
  });
  if (result.state === 'missed') {
    return result;
  }
  if (result.state !== 'unclean') {
    const { caught, unclear } = result;
    if (!caught.length && !unclear.length) {
      return result;
    }
    // A target that turned red meanwhile looks like the effect of each change.
    limit(end);
    const { failed: red } = await runClean(ctx, local);
    const still = await failAgain(ctx, red);
    if (!still.length) {
      return result;
    }
    result.failed = still;
  }
  const { failed: turned } = result;
  return { ...nothing, state: 'unclean', failed: turned, late: true };
}

/** Prove a check rule on this checkout, instead of running the checks once.
 * @param {WrapperRun} run - Launch with a plan
 * @param {Supervisor} supervisor - Child controls
 * @param {Pick<AgentIo,'output'|'collector'>} io - Job log, and where the wrapper notes its errors
 * @param {number} [graceMs] - What a changed run may take beside three times the clean one
 * @returns {Promise<ChildExit>} Success with every result, also a bad one */
export async function runProof(
  run,
  supervisor,
  { output, collector },
  graceMs = MINUTE_MS
) {
  const plan = /** @type {ProofPlan} */ (run.spec.proof);
  const end = Date.now() + plan.timeoutMs;
  let stopAt = end;
  const timer = setInterval(() => {
    if (Date.now() >= stopAt) {
      supervisor.kill();
    }
  }, LIMIT_POLL_MS);
  const own = { ...run, spec: { ...run.spec, checkBase: plan.commit } };
  /** @param {number} at - When the current run has to end */
  const limit = at => {
    stopAt = Math.min(at, end);
  };
  try {
    run.proofResult = await prove(
      { run: own, supervisor, plan, output },
      { end, graceMs, limit }
    );
    return { code: 0, signal: null, spawnError: null };
  } catch (error) {
    collector.noteError(String(/** @type {Error} */ (error).message));
    return { code: 1, signal: null, spawnError: null };
  } finally {
    clearInterval(timer);
  }
}
