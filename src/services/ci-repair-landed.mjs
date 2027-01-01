/** A check that was left out and fails after landing gets one job that repairs
 * it, where CI repair is on. GitHub never ran it, so the other pass does not
 * see it. */

import { randomUUID } from 'node:crypto';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';

import {
  edit,
  isFixing,
  planFacts,
  plansOf,
  WAIT_MS,
} from './check-plan-records.mjs';
import { localItem } from './check-results.mjs';
import { stepsOf } from './check-steps.mjs';
import {
  answer,
  giveUp,
  takeBack,
  tellAll,
  wasRepair,
} from './ci-repair-landed-twins.mjs';
import {
  isRepairOn,
  isRepairPaused,
  LANDED,
  LIMITS,
  overLimit,
  repairUsage,
} from './ci-repair-limits.mjs';
import { landedRepairPrompt } from './ci-repair-prompts.mjs';
import { NOTHING_LEFT, withLockedRepairs } from './ci-repair-steps.mjs';
import { ACTOR, gaveUp, isBranchBusy, retire } from './ci-repair-work.mjs';
import { workStates } from './review/followup-work.mjs';
import { keepRepairedIssueWork } from './tasks/words.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { PlanRecord, Plans, Recorded } from './check-plan-records.mjs' */
/** @import { Deps } from './ci-repair-steps.mjs' */
/** @import { Project } from './types.d.ts' */
/** @import { Broken, GivenUp, Pass } from './ci-repair-landed-twins.mjs' */

const WEEK_MS = 7 * DAY_MS;

/** The queue refused a job, so the whole decision has to be made again. */
class Refused extends Error {}

/** What came of the job that repairs these checks.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {string} id - The job
 * @param {Broken[]} list - Checks it is for */
async function follow(deps, pass, id, list) {
  /** Green again means that nothing is left to do or to say.
   * @param {GivenUp} why - What a person is told if not
   * @param {'landed'|'off'} [end] - How it ends if it is */
  const over = async (why, end = 'off') => {
    for (const broken of list) {
      const red = await pass.isRed(broken);
      if (red) {
        giveUp(pass, broken, why);
      } else {
        broken.item.fix = { ...broken.item.fix, end };
      }
    }
  };
  const job = await deps.store.get(
    'SELECT id, state, created_at, started_at, metadata FROM jobs WHERE id = ?',
    [id]
  );
  // Also one that is parked until somebody lets it start.
  const idle = job && ['queued', 'parked'].includes(job.state) && !gaveUp(job);
  if (idle && job.started_at === null) {
    const red = await Promise.all(list.map(pass.isRed));
    const late = deps.clock.now() - Number(job.created_at) >= WAIT_MS;
    if (red.includes(true) && !late) {
      return;
    }
    await deps.queue.cancel(id, { ...ACTOR, reason: NOTHING_LEFT });
    await over('late');
    return;
  }
  if (job && gaveUp(job)) {
    await retire(deps, job);
    await over('ended');
    return;
  }
  const works = await workStates(deps, [id]);
  const work = works.get(id);
  if (work?.state === 'landed') {
    await over('still', 'landed');
  } else if (!work || work.state === 'ended') {
    await over('ended');
  }
}

/** GitHub's repair can be about the same fault.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @returns {Promise<boolean>} Whether no job can start yet */
async function isBlocked(deps, { project, branch }) {
  const paused = await isRepairPaused(deps, project, branch);
  if (paused) {
    return true;
  }
  const busy = await isBranchBusy(deps, {
    project_id: project.id,
    repair: '',
    branch,
  });
  if (busy) {
    return true;
  }
  const open = await deps.store.get(
    `SELECT id FROM ci_repair_steps WHERE project_id = ? AND branch = ?
     AND closed_at IS NULL AND told IS NULL LIMIT 1`,
    [project.id, branch]
  );
  return Boolean(open);
}

/** @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {Broken[]} list - Checks that one job repairs */
async function start(deps, pass, list) {
  const { project, branch, plans } = pass;
  const repair = `${LANDED}${randomUUID()}`;
  const used = await repairUsage(deps, project.id, repair);
  // Without room for its review the repair could not land.
  const why = overLimit(used, 2) ? 'budget' : pass.refused && 'start';
  if (why) {
    for (const broken of list) {
      giveUp(pass, broken, why);
    }
    return;
  }
  const checks = new Map(list.map(({ item }) => [item.items[0], item]));
  const names = [...checks.values()].map(item => item.name).join(', ');
  let job;
  try {
    job = await deps.queue.enqueue(
      {
        project: project.id,
        title: `Fix ${names} on ${branch}`.slice(0, 200),
        prompt: landedRepairPrompt({ branch, checks: [...checks.values()] }),
        mode: 'rw',
        baseRef: branch,
        priority: 100,
        maxAttempts: 1,
        metadata: { ciRepair: repair, ciBranch: branch, ciRepairWork: true },
      },
      ACTOR
    );
  } catch (error) {
    throw isVespiaryError(error)
      ? new Refused('Could not start the repair of a check', { cause: error })
      : error;
  }
  for (const { record } of list) {
    await keepRepairedIssueWork(deps, job.id, {
      project: project.id,
      repair,
      sha: record.sha,
      entry: record.entry,
    });
  }
  const at = deps.clock.now();
  for (const { item } of list) {
    item.fix = { ...item.fix, job: job.id, repair };
  }
  plans.fixes = [
    ...(plans.fixes ?? []).filter(fix => fix.at > at - WEEK_MS),
    ...[...checks.keys()].map(item => ({ item, at })),
  ];
}

/** @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {Broken[]} list - Checks without a job that have one name and red
 * @returns {Promise<Broken[]>} Those that a new job can be for */
async function sift(deps, pass, list) {
  // One repair among the landings of a red is enough to leave it alone.
  let repaired = false;
  for (const { record } of list) {
    const was = await wasRepair(deps, record);
    repaired ||= was;
  }
  const state = await answer(deps, pass, { list, repaired });
  if (state === 'joined') {
    return [];
  }
  const now = deps.clock.now();
  const [first] = list;
  const red = await pass.isRed(first);
  const recent = (pass.plans.fixes ?? []).filter(
    fix => fix.item === first.item.items[0] && fix.at > now - WEEK_MS
  );
  const ready = [];
  for (const broken of list) {
    if (!red) {
      broken.item.fix = { ...broken.item.fix, end: 'off' };
    } else if (repaired) {
      giveUp(pass, broken, 'repaired');
    } else if (recent.length >= LIMITS.week) {
      giveUp(pass, broken, 'week');
    } else if (state === 'free') {
      ready.push(broken);
    } else if (now - Number(broken.item.fix?.since) >= WAIT_MS) {
      giveUp(pass, broken, 'waited');
    }
  }
  return ready;
}

/** Checks without a job: give each an end, or put them all into one.
 * @param {Deps} deps - Transaction
 * @param {Pass} pass - One look
 * @param {Broken[]} wanted - Them */
async function decide(deps, pass, wanted) {
  const now = deps.clock.now();
  const ready = [];
  const alike = Map.groupBy(
    wanted,
    ({ item }) => `${item.items[0]} ${item.red}`
  );
  for (const list of alike.values()) {
    const free = await sift(deps, pass, list);
    ready.push(...free);
  }
  if (!ready.length) {
    return;
  }
  const blocked = await isBlocked(deps, pass);
  if (!blocked) {
    await start(deps, pass, ready);
    return;
  }
  for (const broken of ready) {
    if (now - Number(broken.item.fix?.since) >= WAIT_MS) {
      giveUp(pass, broken, 'waited');
    }
  }
}

/** @param {Deps} deps - Transaction
 * @param {Project} project - Project
 * @param {string} branch - Where it landed
 * @param {Broken[]} open - Checks to repair
 * @returns {Pass['isRed']} Whether one still fails there, with the command that
 * was left out. Read once, and only if asked */
function redOf(deps, project, branch, open) {
  /** @type {Promise<Set<string>>|undefined} */
  let red;
  /** @returns {Promise<Set<string>>} The commands that are red */
  const read = async () => {
    const defaults = await deps.settings.get('mergeQueue');
    const policy = resolveQueue(defaults, project.providerOverrides);
    // Of a check that GitHub runs as well, GitHub's repair takes over.
    const steps = stepsOf(policy, project).steps.filter(
      step =>
        !step.ci &&
        open.some(({ item }) => item.items.includes(localItem(step.command)))
    );
    // Red is a matter of the branch, not of a part of the code.
    const { facts } = await planFacts(deps, project.id, {
      steps,
      folder: '',
      branch,
    });
    return new Set(
      steps.flatMap((step, i) =>
        facts[i].red ? [localItem(step.command)] : []
      )
    );
  };
  return async ({ item }) => {
    red ??= read();
    const found = await red;
    return item.items.some(id => found.has(id));
  };
}

/** @param {Deps} deps - Transaction that locks the repairs of the project
 * @param {{project:string,branch:string,refused:boolean}} scope - Where
 * @returns {Promise<void>} */
const look = (deps, { project: id, branch, refused }) =>
  edit(deps, id, async plans => {
    const project = await deps.projects.get(id, { idOnly: true });
    const open = plans.list
      .filter(record => record.branch === branch)
      .flatMap(record =>
        record.left.filter(isFixing).map(item => ({ record, item }))
      );
    const pass = {
      project,
      branch,
      plans,
      refused,
      isRed: redOf(deps, project, branch, open),
      told: new Map(),
    };
    if (!isRepairOn(project)) {
      for (const { item } of open) {
        if (item.fix?.repair) {
          await takeBack(deps, id, item.fix.repair);
        }
        item.fix = { ...item.fix, end: 'off' };
      }
      return;
    }
    const jobs = Map.groupBy(
      open.filter(({ item }) => item.fix?.job),
      ({ item }) => String(item.fix?.job)
    );
    for (const [job, list] of jobs) {
      await follow(deps, pass, job, list);
    }
    const wanted = open.filter(({ item }) => !item.fix?.job && !item.fix?.end);
    await decide(deps, pass, wanted);
    await tellAll(deps, pass);
  });

/** One look at the checks of a branch that wait for a repair. Two leaders, or
 * one that starts again, wait for each other here and see what was started.
 * @param {Deps} deps - Services
 * @param {string} project - Project id
 * @param {string} branch - Where the queue lands
 * @returns {Promise<unknown>} Why the queue refused a job, if it did */
export async function repairLanded(deps, project, branch) {
  const { list } = await plansOf(deps, project);
  // Nearly always there is nothing, which needs no lock.
  if (!list.some(r => r.branch === branch && r.left.some(isFixing))) {
    return;
  }
  /** @param {boolean} refused - Whether the queue took no job just now
   * @returns {Promise<void>} */
  const once = refused =>
    withLockedRepairs(deps, project, () =>
      look(deps, { project, branch, refused })
    );
  try {
    await once(false);
  } catch (error) {
    if (!(error instanceof Refused)) {
      throw error;
    }
    // The queue refused the job, so the whole decision is made again.
    await once(true);
    return error.cause;
  }
}
