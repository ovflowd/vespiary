/** The plan of a queued change: which checks it can do without. Its check jobs
 * run the rest (`planned-checks.mjs`). What happens after landing is in
 * `left-out-checks.mjs`. */

import { posix } from 'node:path';

import { git } from '#executor/git.mjs';
import { itemsOf } from '#services/check-plan-records.mjs';
import {
  choose,
  commandsOf,
  parsePlan,
  partOf,
  plannable,
  setsUpChecks,
} from '#services/check-plan.mjs';
import { matchSteps } from '#services/check-step-match.mjs';
import { listMark, stepsOf } from '#services/check-steps.mjs';
import { ASKED, trialSteps, untried } from '#services/check-trials.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { approvalsOf } from './entry-approvals.mjs';
import { laterNode } from './left-out-checks.mjs';
import { switchedOn } from './orchestrator-approval.mjs';
import { droppedOf, wholeCommand } from './planned-checks.mjs';
import { isProtectedPath } from './protected-path.mjs';
import { replaced } from './range-approval.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Step, StepList } from '#services/check-steps.mjs' */
/** @import { Choice, Proposal, StepFacts } from '#services/check-plan.mjs' */
/** @import { PlanRecord } from '#services/check-plan-records.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

/** Patterns of `when` that are looked up in the tree. A step with another one
 * runs. */
const PATTERNS_MAX = 32;

const NO_RUNNER = 'no node could run it afterwards';

/** @param {GitOptions} options - Private repo
 * @param {string} commit - Commit
 * @param {string[]} specs - Pathspecs
 * @returns {Promise<string[]>} The files of that commit that they name */
async function filesIn(options, commit, specs) {
  const empty = await git(['mktree'], { ...options, input: '' });
  const listed = await git(
    [
      'diff-tree',
      '-r',
      '--no-renames',
      '--name-only',
      '-z',
      empty.trim(),
      commit,
      '--',
      ...specs,
    ],
    options
  );
  return listed.split('\0').filter(Boolean);
}

/** @param {GitOptions} options - Private repo with both commits
 * @param {Entry} e - Entry with a candidate
 * @returns {Promise<{path:string,deleted:boolean}[]>} What landing it changes, a
 * moved file under both names */
async function changesOf(options, e) {
  const output = await git(
    [
      'diff-tree',
      '-r',
      '--no-renames',
      '--name-status',
      '-z',
      String(e.base),
      String(e.candidate),
    ],
    options
  );
  const fields = output.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ path: fields[i + 1], deleted: fields[i] === 'D' });
  }
  return changes;
}

/** A pattern that matches no file says nothing, so its step runs.
 * @param {GitOptions} options - Private repo
 * @param {string} commit - Candidate
 * @param {Step[]} steps - All steps
 * @returns {Promise<Set<string>>} Patterns of `when` that match a file */
async function livePatterns(options, commit, steps) {
  const patterns = new Set(steps.flatMap(step => step.when));
  const live = new Set();
  for (const pattern of [...patterns].slice(0, PATTERNS_MAX)) {
    const files = await filesIn(options, commit, [`:(glob)${pattern}`]);
    if (files.length) {
      live.add(pattern);
    }
  }
  return live;
}

/** Why every check runs, whatever anybody says. The note of the queue on
 * protected paths knows the files that scripts and pipelines name; a manifest
 * counts here with any change.
 * @param {Entry} e - Entry with a candidate
 * @param {string[]} paths - Changed files
 * @param {{p:Project,steps:Step[]}} project - Its commands
 * @returns {string|undefined} The reason, if there is one */
function protects(e, paths, { p, steps }) {
  const commands = commandsOf(p, steps);
  const noted = e.protectedChange?.path;
  const path =
    noted ||
    paths.find(
      file => isProtectedPath(file, { commands }) || setsUpChecks(file)
    );
  if (path) {
    return `the change touches ${posix.basename(path)}`;
  }
  return noted === '' ? undefined : 'the change could not be read';
}

/** @param {GitOptions} options - Private repo with the candidate
 * @param {string} commit - Candidate
 * @param {StepList} list - All steps
 * @param {Map<string,Proposal>} proposals - What the reviewer said
 * @returns {Promise<(string[]|undefined)[]>} For each step the files it is to
 * run, if each is a test of it that is there */
async function namedFiles(options, commit, list, proposals) {
  const named = list.steps.map(({ name }) => {
    const proposal = proposals.get(name);
    return proposal?.how === 'only'
      ? proposal.text.split(/\s+/).filter(Boolean)
      : [];
  });
  const wanted = [...new Set(named.flat())];
  if (!wanted.length) {
    return [];
  }
  const match = await matchSteps(list, wanted);
  const specs = wanted.map(file => `:(literal)${file}`);
  const found = await filesIn(options, commit, specs);
  const there = new Set(found);
  return named.map((files, i) => {
    const tests = new Set(match.steps[i].tests);
    return files.length &&
      files.every(file => tests.has(file) && there.has(file))
      ? files
      : undefined;
  });
}

/** @param {GitOptions} options - Private repo with the candidate
 * @param {Entry} e - Entry
 * @param {{p:Project,list:StepList,policy:Policy,proposals:Map<string,Proposal>}} about - The project's steps and what the reviewer said
 * @returns {Promise<{all?:string,folder:string,change:object[]}>} What the change
 * itself says about each step */
async function readChange(options, e, { p, list, policy, proposals }) {
  const { steps } = list;
  const unread = {
    folder: '',
    change: steps.map(() => ({
      when: true,
      editsTests: [],
      deletesTest: false,
      required: false,
    })),
  };
  // Without this note nothing says that the change was read.
  if (e.protectedChange?.path !== '') {
    return { all: protects(e, [], { p, steps }), ...unread };
  }
  const changes = await changesOf(options, e);
  const paths = changes.map(change => change.path);
  const all = protects(e, paths, { p, steps });
  if (all) {
    return { all, ...unread };
  }
  const match = await matchSteps(list, paths);
  if (match.all) {
    return { all: match.reason ?? 'the change touches everything', ...unread };
  }
  const commit = String(e.candidate);
  const named = await namedFiles(options, commit, list, proposals);
  const live = await livePatterns(options, commit, steps);
  const deleted = new Set(
    changes.filter(change => change.deleted).map(change => change.path)
  );
  const change = steps.map((step, i) => {
    const { when, tests } = match.steps[i];
    return {
      when: when || !step.when.every(pattern => live.has(pattern)),
      editsTests: tests.filter(file => !deleted.has(file)),
      deletesTest: tests.some(file => deleted.has(file)),
      ...(named[i] && { files: named[i] }),
      // What GitHub's protection asks for is only known when it is read.
      required: Boolean(
        step.ci &&
        (policy.waitForRequiredCI || policy.requiredChecks?.includes(step.ci))
      ),
    };
  });
  return { folder: partOf(paths), change };
}

/** Only a review of exactly this landing plans for it. Work that an agent
 * changed afterwards follows the project's settings, as does a landing with
 * earlier work that the reviewer did not read, such as under a follow-up.
 * @param {ModuleContext} ctx - Leader
 * @param {{lane:Lane,entry:Entry}} work - Planned entry
 * @param {Set<string>} names - Steps that may be left out
 * @returns {Promise<Map<string,Proposal>>} What the reviewer would not run */
async function proposalsFor({ services }, { lane, entry: e }, names) {
  const more = e.range || e.gate || replaced(lane, e).length > 0;
  if (e.reworked || e.repair || more) {
    return new Map();
  }
  const review = await services.jobs.get(e.review);
  return review.metadata.reviewCommit === e.head ||
    review.metadata.baseCommit === e.head
    ? parsePlan(review.resultSummary ?? '', names)
    : new Map();
}

/** @param {Step[]} steps - All steps, under the names the items have
 * @param {Choice['left']} left - Checks of a plan
 * @returns {PlanRecord['left']} As they are kept */
const recorded = (steps, left) =>
  left.map(item => {
    const step = /** @type {Step} */ (
      steps.find(one => one.name === item.name)
    );
    return {
      name: item.name,
      items: itemsOf(step),
      run: wholeCommand(step),
      ci: step.ci,
      estimated: item.sure !== null,
    };
  });

/** Keep the record of a plan that leaves something out, without which nothing
 * would run it afterwards, and of the checks that were only tried.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{lane:Lane,steps:Step[],entry:Entry,folder?:string,trials?:PlanRecord['left']}} work - Planned entry */
async function keepRecord({ services }, p, work) {
  const { lane, steps, entry: e, trials = [] } = work;
  const left = [...recorded(steps, e.plan?.left ?? []), ...trials];
  if (!left.length) {
    return;
  }
  await services.checkHistory.notePlan(p.id, {
    entry: e.id,
    sha: String(e.plan?.candidate ?? e.candidate),
    branch: qualifiedBranchName(lane.base),
    folder: String(e.plan?.folder ?? work.folder),
    left,
  });
}

/** Plans of others push the record of one that waits long to the end of the
 * line, so it is written again right before its shortened landing.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{lane:Lane,entry:Entry,policy:Policy}} work - About to be pushed */
export async function keepPlan(ctx, p, { lane, entry, policy }) {
  if (entry.plan?.followed) {
    const { steps } = stepsOf(policy, p);
    await keepRecord(ctx, p, { lane, steps, entry });
  }
}

/** A plan can wait for checks or a person, while a check that it leaves out
 * fails after another landing. So the history is read again before the push.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{lane:Lane,entry:Entry,policy:Policy}} work - About to be pushed
 * @returns {Promise<boolean>} Whether a check that it left out has to run now */
export async function planOutdated(ctx, p, { lane, entry, policy }) {
  const { plan } = entry;
  if (!plan?.followed) {
    return false;
  }
  const follow = await followed(ctx, p);
  if (!follow) {
    return true;
  }
  const { steps } = stepsOf(policy, p);
  const { facts } = await ctx.services.checkHistory.planFacts(p.id, {
    steps,
    folder: plan.folder,
    branch: qualifiedBranchName(lane.base),
  });
  return plan.left.some(item => {
    const fact = facts[steps.findIndex(step => step.name === item.name)];
    // The queue ran all of a check of which only some files are needed.
    return (
      item.how !== 'only' &&
      (fact.red || fact.wrongHere || fact.unclear || fact.waiting)
    );
  });
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Its list of steps
 * @returns {Promise<boolean>} Whether plans of it still count, told once when
 * they stop */
async function followed({ services }, p) {
  const { checkHistory, eventsLog } = services;
  const { follow, now } = await checkHistory.followPlans(p.id, listMark(p));
  if (now) {
    await eventsLog.append('alert', {
      subject: { kind: 'project', id: p.id },
      data: {
        level: 'warn',
        kind: 'checks.follow-off',
        projectId: p.id,
        alertTitle: 'Every check runs again',
        text: `Two checks that were left out in ${p.name} would have failed. The merge queue runs every check again until an owner changes the list of check steps on the dashboard.`,
      },
    });
  }
  return follow;
}

/** @param {Step[]} steps - All steps
 * @param {{name:string,how:string}[]} left - What the plan leaves out
 * @param {{facts:{red?:boolean}[],whole:boolean}} about - Whether each check
 * is red, and whether all of every check runs
 * @returns {string[][]} What the check jobs run */
function commandsFor(steps, left, { facts, whole }) {
  // The queue runs no part of a check: what only needs some files runs whole.
  const out = new Set(droppedOf(left));
  return steps.flatMap((step, i) => {
    if (out.has(step.name)) {
      return [];
    }
    // A red check could be missed by the tests that its own tool picks.
    return [whole || facts[i].red ? wholeCommand(step) : step.command];
  });
}

/** What a yes to the checks that are tried would have left out. The floor is
 * that of real use, and what runs stays as it is.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{open:ReturnType<typeof untried>,facts:StepFacts[],proposals:Map<string,Proposal>,all?:string,alone:boolean}} about - The checks and the change
 * @returns {Promise<PlanRecord['left']>} Items of a record */
async function trialsOf({ services }, p, { open, facts, ...change }) {
  const asked = /** @type {any} */ (await services.kv.get(ASKED, p.id));
  const { list, names } = trialSteps(open, facts, asked);
  const { left } = choose(list, facts, change);
  const tried = left.filter(item => names.has(item.name));
  return recorded(list, tried).map(item => ({ ...item, trial: true }));
}

/** @param {Step[]} steps - All steps
 * @param {Project} p - Its list of them
 * @param {unknown[]} unseen - What lets work land there without a person
 * @returns {ReturnType<typeof untried>} The checks to try, none where a yes
 * would change nothing */
const triedIn = (steps, p, unseen) =>
  unseen.some(Boolean) ? { list: steps, names: new Set() } : untried(steps, p);

/** Plan what this candidate can do without, and what it could if a person said
 * yes. Whatever fails here leaves no plan, so every check runs.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - Private repo with the candidate
 * @param {{p:Project,lane:Lane,entry:Entry,policy:Policy}} work - Entry and project */
export async function planChecks(ctx, options, { p, lane, entry: e, policy }) {
  delete e.plan;
  try {
    const list = stepsOf(policy, p);
    const { steps, unreadable } = list;
    const byItself = await switchedOn(ctx, lane);
    const automatic = policy.approvalMode === 'automatic';
    const open = triedIn(steps, p, [lane.grant, byItself, automatic]);
    const real = steps.some(step => plannable(step) || step.selects);
    if (unreadable || !(real || open.names.size)) {
      return;
    }
    const names = new Set([
      ...steps.filter(plannable).map(step => step.name),
      ...open.names,
    ]);
    const proposals = await proposalsFor(ctx, { lane, entry: e }, names);
    if (!real && !proposals.size) {
      return;
    }
    const about = { p, list, policy, proposals };
    const { all: always, folder, change } = await readChange(options, e, about);
    const runner = await laterNode(ctx, p);
    const all = always ?? (runner ? undefined : NO_RUNNER);
    const { jobs, checkHistory } = ctx.services;
    const root = await jobs.workRoot(e.id);
    const history = await checkHistory.planFacts(p.id, {
      steps,
      folder,
      work: { entry: e.id, root },
      branch: qualifiedBranchName(lane.base),
    });
    const facts = /** @type {StepFacts[]} */ (
      history.facts.map((fact, i) => ({ ...fact, ...change[i] }))
    );
    // An approval of an earlier candidate carries over, unseen.
    const alone = Boolean(lane.grant) || byItself || approvalsOf(e).length > 0;
    const said = { proposals, all, alone };
    const trials = await trialsOf(ctx, p, { open, facts, ...said });
    if (real) {
      const { left, kept, of } = choose(steps, facts, said);
      const candidate = String(e.candidate);
      const follow = await followed(ctx, p);
      const run = commandsFor(steps, left, {
        facts,
        whole: alone || Boolean(all),
      });
      const plan = { candidate, folder, left, kept, of, followed: false };
      e.plan = { ...plan, ...(follow ? { run } : { off: true }) };
    }
    await keepRecord(ctx, p, { lane, steps, entry: e, folder, trials });
  } catch (error) {
    delete e.plan;
    ctx.log.warn({ err: error, id: e.id }, 'Could not plan the checks');
  }
}
