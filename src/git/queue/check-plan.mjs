/** The plan of a queued change: which checks it could do without. It is only
 * shown, as the queue runs every check. After landing, what nothing has run is
 * run, and a failure marks the landing that was thought not to need it. */

import { posix } from 'node:path';

import { git } from '#executor/git.mjs';
import { itemsOf } from '#services/check-plan-records.mjs';
import {
  choose,
  parsePlan,
  plannable,
  setsUpChecks,
  sureness,
} from '#services/check-plan.mjs';
import { matchSteps } from '#services/check-step-match.mjs';
import { stepsOf } from '#services/check-steps.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { countChecks, enqueueCheck } from './check-jobs.mjs';
import { isProtectedPath } from './protected-path.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Step, StepList } from '#services/check-steps.mjs' */
/** @import { Proposal } from '#services/check-plan.mjs' */
/** @import { PlanRecord } from '#services/check-plan-records.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

/** Folders that name a part of the code, at most. */
const PART_DEPTH = 4;
/** Patterns of `when` that are looked up in the tree. A step with another one
 * runs. */
const PATTERNS_MAX = 32;
const WAITING = new Set(['queued', 'leased', 'running']);

/** @param {string[]} paths - Changed files
 * @returns {string} The deepest folder that holds all of them, empty for the top */
function partOf(paths) {
  const [first = [], ...rest] = paths.map(path => path.split('/').slice(0, -1));
  let depth = Math.min(first.length, PART_DEPTH);
  for (const folders of rest) {
    let same = 0;
    while (same < depth && folders[same] === first[same]) {
      same++;
    }
    depth = same;
  }
  return first.slice(0, depth).join('/');
}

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

/** @param {Project} p - Project
 * @param {Step[]} steps - All steps
 * @returns {string[]} The commands whose files count like settings of a check */
const commandsOf = (p, steps) => [
  ...steps.flatMap(({ command, subset, whole }) =>
    [command, subset, whole].flatMap(argv => (argv ? [argv.join(' ')] : []))
  ),
  p.setupCommand ?? '',
];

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

/** Only a review of exactly this change plans for it. Work that an agent changed
 * afterwards follows the project's settings.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Entry
 * @param {Set<string>} names - Steps that may be left out
 * @returns {Promise<Map<string,Proposal>>} What the reviewer would not run */
async function proposalsFor({ services }, e, names) {
  if (e.reworked || e.repair) {
    return new Map();
  }
  const review = await services.jobs.get(e.review);
  return review.metadata.reviewCommit === e.head ||
    review.metadata.baseCommit === e.head
    ? parsePlan(review.resultSummary ?? '', names)
    : new Map();
}

/** Write down what this candidate could do without. It changes nothing about
 * what runs, so no fault here may stop the queue.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - Private repo with the candidate
 * @param {{p:Project,lane:Lane,entry:Entry,policy:Policy}} work - Entry and project */
export async function planChecks(ctx, options, { p, lane, entry: e, policy }) {
  delete e.plan;
  try {
    const list = stepsOf(policy, p);
    const { steps, unreadable } = list;
    if (unreadable || !steps.some(plannable)) {
      return;
    }
    const names = new Set(steps.filter(plannable).map(step => step.name));
    const proposals = await proposalsFor(ctx, e, names);
    const about = { p, list, policy, proposals };
    const { all, folder, change } = await readChange(options, e, about);
    const { jobs, checkHistory } = ctx.services;
    const root = await jobs.workRoot(e.id);
    const history = await checkHistory.planFacts(p.id, {
      steps,
      folder,
      work: { entry: e.id, root },
    });
    const facts = history.facts.map((fact, i) => ({ ...fact, ...change[i] }));
    const { left, kept, of } = choose(steps, /** @type {any} */ (facts), {
      proposals,
      all,
    });
    const { held, tried } = history;
    const candidate = String(e.candidate);
    const sure = sureness(left, history);
    e.plan = { candidate, left, kept, of, sure, held, tried };
    if (!left.length) {
      return;
    }
    await checkHistory.notePlan(p.id, {
      entry: e.id,
      sha: candidate,
      branch: qualifiedBranchName(lane.base),
      folder,
      left: left.map(item => {
        const step = /** @type {Step} */ (
          steps.find(one => one.name === item.name)
        );
        return {
          name: item.name,
          items: itemsOf(step),
          run: step.whole ?? step.command,
          ci: step.ci,
          estimated: item.sure !== null,
        };
      }),
    });
  } catch (error) {
    delete e.plan;
    ctx.log.warn({ err: error, id: e.id }, 'Could not plan the checks');
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Queue
 * @param {string} branch - Where it lands */
async function settle(ctx, p, lane, branch) {
  const { jobs, checkHistory, eventsLog } = ctx.services;
  const { wrong, run, read } = await checkHistory.settlePlans(p.id, branch);
  for (const { entry, sha, names, unseen } of wrong) {
    const e = lane.entries.find(item => item.id === entry);
    if (e?.plan?.candidate === sha) {
      e.plan.wrong = names;
    }
    if (unseen.length) {
      const failed = unseen.map(
        ({ name, red }) => `${name} failed on ${red.slice(0, 12)}`
      );
      await eventsLog.append('alert', {
        subject: { kind: 'project', id: p.id },
        data: {
          level: 'warn',
          kind: 'checks.left-out',
          projectId: p.id,
          alertTitle: 'A check failed after landing',
          text: `${failed.join(', ')}, but ${sha.slice(0, 12)} was thought not to need ${unseen.length > 1 ? 'them' : 'it'}.`,
        },
      });
    }
  }
  for (const record of read) {
    const job = await jobs.get(String(record.job)).catch(() => undefined);
    if (job && WAITING.has(job.state)) {
      continue;
    }
    // Its rows are read by the next pass.
    if (job) {
      await countChecks(ctx, lane, [record.sha], [job.id]);
    }
    await checkHistory.planRan(p.id, record, { done: true });
  }
  if (lane.paused) {
    return;
  }
  for (const record of run) {
    // The work of one can be deleted, which must not hold up the others.
    await runLater(ctx, p, record).catch(error => {
      ctx.log.warn(
        { err: error, id: record.entry },
        'Could not run left-out checks'
      );
    });
  }
}

/** Run on the landed commit what nothing ran, on the leader, so not on the node
 * that only did the work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Landed, with those checks */
async function runLater(ctx, p, record) {
  const { kv, checkHistory } = ctx.services;
  await kv.transaction(async () => {
    const job = await enqueueCheck(
      ctx,
      p,
      { id: record.entry },
      {
        ref: record.sha,
        checks: record.left.map(item => item.run),
        nodeAffinity: ctx.nodeId,
      }
    );
    await checkHistory.planRan(p.id, record, { job });
  });
}

/** Learn what came of earlier plans, and run what nothing has run.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Queue that is saved afterwards */
export async function settleChecks(ctx, p, lane) {
  try {
    await settle(ctx, p, lane, qualifiedBranchName(lane.base));
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not follow up on left-out checks');
  }
}
