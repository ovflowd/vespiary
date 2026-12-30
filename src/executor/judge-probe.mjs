import { checkCommand } from './check-command.mjs';
import { failuresOf } from './check-report.mjs';
import { subsetArgument } from './check-selection.mjs';
import { metFullDisk } from './failure-kind.mjs';

/** @import { CheckRun } from './check-report.mjs' */
/** @import { ProofPlan } from './rule-proof.mjs' */
/** @import { AgentIo, Supervisor, WrapperRun } from './types.d.ts' */
/** @typedef {ProofPlan['files'][number]} Entry */
/** @typedef {Entry['selected']} Selected */
/** @typedef {{run:WrapperRun,supervisor:Supervisor,plan:ProofPlan,output:AgentIo['output']}} Launch */
/** @typedef {{clean:CheckRun[],works:Set<string>,fails:Set<number>,within:<T>(work:()=>Promise<T>)=>Promise<T>}} Known */
/** @typedef {{apply:()=>Promise<void>,restore:()=>Promise<void>}} Edit */
/** @typedef {Launch & Known & Edit} Context */
/** @typedef {'quiet'|'caught'|'whole'|'missed'|'unclear'|'verify'|'unclean'} Outcome */

/** Run a check once.
 * @param {Launch} ctx - Launch
 * @param {number} index - Position of the check
 * @param {string[]} [files] - Only these, through its `subset` arguments
 * @returns {Promise<CheckRun>} Exit code and report */
export async function runCheck(
  { run, supervisor, plan, output },
  index,
  files
) {
  const { spec } = run;
  const checks = [...(spec.checks ?? [])];
  if (files) {
    const subset = plan.checks[index].subset ?? [];
    checks[index] = [
      ...checks[index],
      ...subset.flatMap(arg => (arg === '{files}' ? files : [arg])),
    ];
  }
  const own = { ...run, checkRuns: [], spec: { ...spec, checks } };
  const { record, report } = await checkCommand(
    { run: own, supervisor, output },
    index,
    true
  );
  if (record.code) {
    const folders = [spec.cwd, run.files.scratch];
    const full = await metFullDisk(report.ends(), folders);
    if (full) {
      throw new Error('ENOSPC: no space left on device');
    }
  }
  return record;
}

/** The failed tests in files that the rule does not select. A report with
 * fewer tests than before does not say what became of the others.
 * @param {CheckRun} record - Failed run
 * @param {CheckRun} clean - The same check without the change
 * @param {string[]} files - Selected files, as arguments
 * @returns {string[]|undefined} Their ids, if the report can tell */
function outside({ compact }, clean, files) {
  if (!compact || compact.count < (clean.compact?.count ?? 0)) {
    return;
  }
  return failuresOf(compact)
    .filter(({ file }) => !files.includes(subsetArgument(file) ?? ''))
    .map(test => test.id);
}

/** Ask the selected files alone when the report does not say what failed.
 * @param {Context} ctx - Launch
 * @param {number} index - Failed check
 * @param {string[]} files - Selected files
 * @returns {Promise<Outcome|undefined>} Nothing when they pass */
async function askSelected(ctx, index, files) {
  const { code } = await ctx.within(() => runCheck(ctx, index, files));
  if (code === null) {
    return 'unclear';
  }
  return code === 0 ? undefined : 'verify';
}

/** Run the whole check again.
 * @param {Context} ctx - Launch, with the change in place
 * @param {number} index - The failed check
 * @param {(again:CheckRun)=>Outcome|Promise<Outcome>} judge - Reads a failure
 * @returns {Promise<Outcome>} Its verdict */
async function again(ctx, index, judge) {
  const record = await ctx.within(() => runCheck(ctx, index));
  if (!record.code) {
    return record.code === 0 ? 'quiet' : 'unclear';
  }
  return judge(record);
}

/** A miss ends the rule for good. So the check has to fail twice, pass without
 * the change and fail with it once more, or the target or chance is to blame.
 * @param {Context} ctx - Launch, with the change in place
 * @param {number} index - The failed check
 * @param {(again:CheckRun)=>Outcome|Promise<Outcome>} judge - Reads another failure
 * @returns {Promise<Outcome>} Its verdict */
async function repeated(ctx, index, judge) {
  const second = await again(ctx, index, judge);
  if (second !== 'missed') {
    return second;
  }
  await ctx.restore();
  const without = await again(ctx, index, () => 'unclean');
  if (without !== 'quiet') {
    return without;
  }
  await ctx.apply();
  return again(ctx, index, judge);
}

/** Count a failure in the selected files once the shorter run has shown that it
 * can fail at all. A command that runs nothing would pass each time.
 * @param {Context} ctx - Launch, with the change in place
 * @param {number} index - The check
 * @param {string[]} files - Selected files
 * @returns {Promise<Outcome>} Unclear if the shorter run passes */
async function counted(ctx, index, files) {
  if (ctx.fails.has(index)) {
    return 'caught';
  }
  const said = await askSelected(ctx, index, files);
  return said ?? 'unclear';
}

/** What the failure of a check says that the rule shortens.
 * @param {Context} ctx - Launch, with the change in place
 * @param {number} index - The check
 * @param {CheckRun} first - Its whole run
 * @param {string[]} files - Selected files
 * @returns {Promise<Outcome>} A miss only for what failed twice */
async function shortened(ctx, index, first, files) {
  const failed = outside(first, ctx.clean[index], files);
  if (!failed) {
    const said = await askSelected(ctx, index, files);
    return said ?? repeated(ctx, index, () => 'missed');
  }
  if (!failed.length) {
    return counted(ctx, index, files);
  }
  return repeated(ctx, index, async record => {
    const others = outside(record, ctx.clean[index], files);
    if (!others) {
      const said = await askSelected(ctx, index, files);
      return said ?? 'missed';
    }
    if (others.some(id => failed.includes(id))) {
      return 'missed';
    }
    return others.length ? 'unclear' : counted(ctx, index, files);
  });
}

/** @param {Context} ctx - Launch, with the change in place
 * @param {number} index - The check
 * @param {CheckRun|undefined} first - Its run
 * @param {Selected[number]|undefined} own - What the rule runs of it
 * @returns {Promise<Outcome>} What this check says about the rule */
async function outcomeOf(ctx, index, first, own) {
  if (!first?.code) {
    return first?.code === 0 ? 'quiet' : 'unclear';
  }
  if (!own) {
    return repeated(ctx, index, () => 'missed');
  }
  return own.files ? shortened(ctx, index, first, own.files) : 'whole';
}

/** Whether the shortened check passes without the change and is shorter. If
 * not, its failure says nothing about the change.
 * @param {Context} ctx - Launch, with the file restored
 * @param {number} index - The check
 * @param {Entry} entry - The file and what the rule runs for it
 * @returns {Promise<boolean>} True once it did in this job for these files */
async function verified(ctx, index, { selected, omits }) {
  const { name } = ctx.plan.checks[index];
  const files = selected.find(c => c.name === name)?.files ?? [];
  const key = JSON.stringify([index, files]);
  if (!ctx.works.has(key)) {
    const { code, compact } = await ctx.within(() =>
      runCheck(ctx, index, files)
    );
    const { compact: whole } = ctx.clean[index];
    const shorter = !omits || Number(compact?.count) < Number(whole?.count);
    if (code === 0 && (!whole || (compact && shorter))) {
      ctx.works.add(key);
    }
  }
  return ctx.works.has(key);
}

/** Run the full set with a change in place and compare it with the rule.
 * @param {Context} ctx - Launch
 * @param {Entry} entry - The file and what the rule runs for it
 * @returns {Promise<{outcome:Outcome,check?:string}>} Whether the change
 * counts. With a miss, the check that fails in a part the rule leaves out, and
 * with `unclean` the one that fails without the change too */
export async function judgeChange(ctx, entry) {
  const { selected } = entry;
  const { checks } = ctx.plan;
  /** @type {CheckRun[]} */
  const runs = [];
  await ctx.within(async () => {
    for (const index of checks.keys()) {
      const record = await runCheck(ctx, index);
      runs.push(record);
      if (record.code === null) {
        break;
      }
    }
  });
  const outcomes = [];
  for (const [index, { name }] of checks.entries()) {
    const own = selected.find(c => c.name === name);
    const outcome = await outcomeOf(ctx, index, runs[index], own);
    if (outcome === 'missed' || outcome === 'unclean') {
      return { outcome, check: name };
    }
    outcomes.push(outcome);
  }
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome === 'verify') {
      await ctx.restore();
      const works = await verified(ctx, index, entry);
      outcomes[index] = works ? 'caught' : 'unclear';
      if (works) {
        ctx.fails.add(index);
      }
    }
  }
  if (outcomes.includes('unclear')) {
    return { outcome: 'unclear' };
  }
  // A whole check beside a shortened one can notice every change, and says
  // nothing about what the rule left out.
  const wanted = selected.some(c => c.files) ? 'caught' : 'whole';
  return { outcome: outcomes.includes(wanted) ? 'caught' : 'quiet' };
}
