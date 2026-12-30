import { scrubText } from '#core/scrub.mjs';
import {
  checkRunsSchema,
  evidenceOf,
  judgeTests,
} from '#executor/check-report.mjs';
import { digest } from '#git/queue/policy.mjs';

import { toJob } from '../job-model.mjs';
import { readsPersonal, report } from './followup-filing.mjs';
import { KNOWN_CHECK } from './followup-rules.mjs';

/** @import {ProjectsService,ServiceDeps} from '../types.d.ts' */
/** @import {FindingDecision} from '#src/review/convergence.mjs' */
/** @import {Row} from '#store/types.d.ts' */
/** @import { CheckRun,Tests } from '#executor/check-report.mjs' */
/** @typedef {Parameters<typeof report>[0]} Context Locked work item */

/** New known test failures of one job that the owner hears of one by one. */
const ANNOUNCED = 10;

/** @param {CheckRun[]} runs - Attempts of the change
 * @param {CheckRun[]} targets - Runs of the target
 * @param {string|undefined} base - Commit of a separate target job
 * @returns {Map<string,{test:Tests[number],run:CheckRun,head:string}>} Each old failure once */
function oldFailures(runs, targets, base) {
  const found = new Map();
  for (const run of runs) {
    const target = targets.find(r => r.index === run.index);
    const head = base ?? run.base;
    if (
      run.state === 'target' ||
      !evidenceOf(run) ||
      !target ||
      typeof head !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(head)
    ) {
      continue;
    }
    for (const test of judgeTests(evidenceOf(target), evidenceOf(run)).known) {
      const id = digest(
        JSON.stringify(['known-check', run.commandId ?? run.command, test.id])
      );
      if (!found.has(id)) {
        found.set(id, { test, run, head });
      }
    }
  }
  return found;
}

/** @param {Context} ctx - Reporting job
 * @param {number} count - New failures nobody heard of one by one */
async function announceRest({ deps, root }, count) {
  if (count > 0) {
    await deps.tx.append(
      'alert',
      { kind: 'followups', id: root.id },
      {
        kind: 'check.known',
        level: 'info',
        projectId: root.projectId,
        alertTitle: 'More known test failures',
        text: `${count} more are listed with the known problems of the project.`,
      }
    );
  }
}

/** In the job settlement transaction, deduplicate across work and check jobs.
 * @param {ServiceDeps & {projects:ProjectsService}} deps - Queue
 * @param {Row} row - Locked job
 * @param {unknown} evidence - Executor measurements
 * @returns {Promise<CheckRun[]|undefined>} The measurements, if they are valid */
export async function fileKnownChecks(deps, row, evidence) {
  const runs = checkRunsSchema.safeParse(evidence).data;
  if (!runs?.some(evidenceOf)) {
    return runs;
  }
  const root = toJob(row);
  const { targets, base } = targetChecks(root, runs);
  if (!targets?.length) {
    return runs;
  }
  const project = await deps.projects.get(root.projectId, {
    idOnly: true,
    lock: true,
  });
  const ctx = { root, project, deps };
  const hidden = await readsPersonal(ctx);
  let added = 0;
  // A broken target can fail thousands of tests at once.
  /** @returns {boolean} Whether this new one is told alone */
  const announce = () => ++added <= ANNOUNCED;
  for (const [id, { test, run, head }] of oldFailures(runs, targets, base)) {
    const finding = knownFinding(test, id, head, run);
    await report(ctx, { reviewId: root.id, head }, finding, {
      rule: KNOWN_CHECK,
      hidden,
      announce,
    });
  }
  await announceRest(ctx, added - ANNOUNCED);
  return runs;
}

/** Find the target run in the author's launch or the queue's check job.
 * @param {Context['root']} root - Reporting job
 * @param {CheckRun[]} runs - Attempts
 * @returns {{targets?:CheckRun[],base?:string}} Evidence supplied before the change */
function targetChecks(root, runs) {
  const comparison =
    root.createdBy === 'merge-queue' ? root.metadata.comparison : undefined;
  const targets = comparison
    ? checkRunsSchema.safeParse(comparison.targetRuns).data
    : runs.filter(r => r.state === 'target');
  return { targets, base: comparison?.checkBase };
}
/** @param {Tests[number]} test - Failing item
 * @param {string} id - Check and case fingerprint
 * @param {string} head - Base commit
 * @param {CheckRun} run - Reporting command
 * @returns {FindingDecision} Nonblocking target finding */
function knownFinding(test, id, head, run) {
  const name = JSON.stringify(scrubText(test.name, 160));
  const path = scrubText(test.file, 300);
  return {
    id,
    class: 'failing-check',
    severity: 'medium',
    blocking: false,
    blocks: false,
    rule: KNOWN_CHECK,
    origin: 'out-of-scope',
    reachable: 'ordinary single-user flow',
    reproduction: null,
    location: { file: path, symbol: name, line: 1, component: 'checks' },
    suggestion: `Check ${run.index + 1} already failed on ${head} in ${JSON.stringify(path)} for ${name}.`,
  };
}
