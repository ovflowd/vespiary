import { MINUTE_MS } from '#core/constants.mjs';
import { onOneLine } from '#core/text.mjs';

import {
  MessageCheckFailure,
  NoRequiredChecks,
  RequiredCIFailed,
} from '../required-ci.mjs';
import { checkReader } from '../required-reader.mjs';
import { resetCheckWait } from './edit-entry.mjs';
import { digest } from './policy.mjs';
import { transient } from './retry.mjs';
import { failureText } from './summary.mjs';

/** @import { CheckReader } from '../required-reader.mjs' */
/** @import { Observation, Requirement } from '../required-ci.mjs' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Policy } from './retry.mjs' */
/** @import { Clock } from '#core/types.d.ts' */

const hint =
  'Run its workflow on pushes to vespiary/** and vespiary-* branches.';
const missingPrefix = 'Required check not reported for ';

/** @param {Entry} entry - Current work
 * @returns {string|undefined} Description from the last complete missing report */
export const missingCheckReason = ({ checksWait, reason }) =>
  checksWait?.missingReason ??
  (reason?.startsWith(missingPrefix) ? reason : undefined);

/** Record when a poll ended without changing the last complete report.
 * @param {Entry} entry - Current work
 * @param {Clock} clock - Leader time
 * @returns {boolean} Whether a known missing report still holds the entry */
export function keepMissingCheckWait(entry, clock) {
  const wait = entry.checksWait;
  if (wait?.missingAt === undefined) {
    return false;
  }
  wait.polledAt = clock.now();
  entry.reason = missingCheckReason(entry);
  return true;
}

/** @param {Requirement} check - Host requirement or selected name
 * @returns {string} Stable identity without storing host text */
const key = ({ context, app_id }) =>
  digest(JSON.stringify([context, Number(app_id) > 0 ? app_id : null]));

/** @param {Requirement[]} checks - Unreported checks
 * @returns {string} Bounded list for the queue and alerts */
const names = checks =>
  onOneLine(
    failureText([...new Set(checks.map(check => check.context))].join(', '))
  );

/** Keep observations separate from proof, which always needs a fresh read.
 * @param {Lane} lane - Current queue
 * @param {Requirement[]} reported - Checks observed on a candidate */
function remember(lane, reported) {
  if (reported.length) {
    lane.reportedChecks = [
      ...new Set([...(lane.reportedChecks ?? []), ...reported.map(key)]),
    ].slice(-500);
  }
}

/** @param {Lane} lane - Current queue
 * @param {string} entry - Leader
 * @param {string} candidate - Exact tip
 * @param {{pending:NonNullable<Observation['pending']>,clock:Clock}} report - Active required check */
function noteCheck(lane, entry, candidate, { pending, clock }) {
  lane.waitingCheck = {
    ...pending,
    entry,
    candidate,
    name: onOneLine(failureText(pending.name)),
    since: clock.now(),
  };
}

/** Clear a report once this entry has a conclusive replacement.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader of the tested work */
export function clearCheck(lane, entry) {
  if (lane.waitingCheck?.entry === entry.id) {
    delete lane.waitingCheck;
  }
}

/** Keep the last complete report while the host is unavailable.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader of the tested work
 * @param {unknown} error - Failed read
 * @returns {boolean} Whether the failure was definitive */
export function clearDefinitiveCheck(lane, entry, error) {
  if (transient(error)) {
    return false;
  }
  clearCheck(lane, entry);
  return true;
}

/** @param {Lane} lane - Current queue
 * @param {Policy} policy - Queue requirements
 * @returns {{named:boolean,protectedCI:boolean,selected?:string[]}|undefined} Checks applicable during local work */
export function previewRequirements(lane, policy) {
  const { requiredChecks: selected, waitForRequiredCI: protectedCI } = policy;
  const named = Boolean(lane.grant);
  if (named || protectedCI || selected?.length) {
    return { named, protectedCI, selected };
  }
}

/** Before a new integration can compete for a runner, look for queued CI
 * even if the local jobs have yet to finish. This read supplies no proof.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {{lane:Lane,entry:Entry}} work - Newly prepared head
 * @param {Policy} policy - Queue requirements */
export async function previewHead(ctx, project, { lane, entry }, policy) {
  const { candidate } = entry;
  const requirements = previewRequirements(lane, policy);
  if (!candidate || !requirements) {
    clearCheck(lane, entry);
    return;
  }
  const { named, protectedCI, selected } = requirements;
  try {
    const read = await checkReader(ctx, project, lane.base);
    /** @type {Observation['pending']} */
    let active;
    await read(candidate, named, selected, {
      advisory: true,
      protectedCI,
      /** @param {Observation} result - Current candidate reports */
      observe: ({ pending }) => {
        active = pending;
      },
    });
    clearCheck(lane, entry);
    if (active?.state === 'queued') {
      noteCheck(lane, entry.id, candidate, {
        pending: active,
        clock: ctx.clock,
      });
    }
  } catch (error) {
    clearDefinitiveCheck(lane, entry, error);
  }
}

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Leader of the tested work
 * @param {{candidate:string,clock:Clock,named?:boolean}} target - Exact tip and grant requirement
 * @returns {(result:Observation)=>void} Record absence only after a complete read */
export function observeChecks(lane, entry, { candidate, clock, named }) {
  return ({ missing, reported, any, pending }) => {
    clearCheck(lane, entry);
    if (
      pending &&
      !entry.aside &&
      (!missing.length || pending.state === 'queued')
    ) {
      noteCheck(lane, entry.id, candidate, { pending, clock });
    }
    remember(lane, reported);
    resetCheckWait(entry, candidate);
    if (!missing.length) {
      if (entry.checksWait?.missingAt !== undefined) {
        delete entry.reason;
        delete entry.checksWait.missingAt;
        delete entry.checksWait.missingReason;
        delete entry.checksWait.polledAt;
      }
      return;
    }
    const now = clock.now();
    const wait = (entry.checksWait ??= { candidate, since: now });
    if (named) {
      wait.protected = true;
    }
    if (
      any ||
      now - wait.since >= 5 * MINUTE_MS ||
      wait.missingAt !== undefined
    ) {
      wait.missingAt = now;
      wait.polledAt = now;
      wait.missingReason = `${missingPrefix}${candidate}: ${names(missing)}. ${hint}`;
      entry.reason = wait.missingReason;
      lane.yieldCheckPoll = true;
    }
  };
}

/** Warn when this queue has no evidence of a workflow covering candidates.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Git project
 * @param {Lane} lane - Queue receiving the grant
 * @param {string[]} [selected] - Additional project requirements */
export async function warnUnseen(ctx, project, lane, selected = []) {
  /** @type {Requirement[]} */
  const checks = selected.map(context => ({ context, app_id: null }));
  try {
    const read = await checkReader(ctx, project, lane.base);
    if (read.requirements) {
      const protectedChecks = await read.requirements();
      checks.push(...protectedChecks);
      // A queue upgraded with work in progress has no observations yet.
      const candidate = lane.entries.find(item => item.candidate)?.candidate;
      if (
        candidate &&
        checks.some(check => !lane.reportedChecks?.includes(key(check)))
      ) {
        /** @param {Observation} result - Candidate reports read during preflight */
        const observe = ({ reported }) => {
          remember(lane, reported);
        };
        await read(candidate, true, selected, { observe });
      }
    }
  } catch {
    // The preflight is advisory. Landing still needs live proof.
  }
  const unseen = checks.filter(
    check => !lane.reportedChecks?.includes(key(check))
  );
  if (unseen.length) {
    await ctx.services.eventsLog.append('alert', {
      subject: { kind: 'project', id: project.id },
      data: {
        kind: 'merge.unseen-check',
        projectId: project.id,
        level: 'warn',
        alertTitle: 'Required check with no retained candidate report',
        text: `${lane.name}/${lane.base} has no retained report for this required check on a candidate branch: ${names(unseen)}. ${hint}`,
      },
    });
  }
}

const waits = 'The standing approval waits for the required checks of';
const orchestratorWaits =
  "The orchestrator's approval waits for the required checks of";
const selectedWait = 'Waiting for successful GitHub checks';
const reportsWait = 'Waiting for GitHub check reports on';

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether an approval that is already there waits for
 * checks, a standing one or the orchestrator's */
export const waitsForChecks = ({ reason }) =>
  [waits, orchestratorWaits].some(start => reason?.startsWith(start));

/** @param {Entry} entry - Tested candidate
 * @returns {string} What a landing request says about an approval that waits */
export const waitedFor = entry => {
  if (!waitsForChecks(entry)) {
    return '';
  }
  const who = entry.reason?.startsWith(orchestratorWaits)
    ? 'The orchestrator'
    : 'The standing approval';
  return ` ${who} waits for required checks that have not passed. It still lands this if they pass before anybody answers. Any answer but yes stops it.`;
};

/** @param {Entry} entry - Queue entry
 * @returns {boolean} Whether the current reason is a required check wait */
export const hasCheckWaitReason = entry =>
  waitsForChecks(entry) ||
  [selectedWait, reportsWait].some(start => entry.reason?.startsWith(start));

/** @typedef {{lane:Lane,entry:Entry,candidate:string,items:Entry[],named:boolean,mandatory?:boolean,grant:boolean,orchestrator?:boolean,selected?:string[],rebuild?:boolean}} CheckTarget */

/** @param {CheckTarget} target - Exact tip and checks
 * @returns {string} What the entry waits for */
function waitingFor({ grant, orchestrator, mandatory, selected, candidate }) {
  if (grant) {
    return `${orchestrator ? orchestratorWaits : waits} ${candidate}`;
  }
  if (selected?.length) {
    return `${selectedWait}: ${selected.join(', ')}`;
  }
  return mandatory
    ? `${selectedWait} on ${candidate}`
    : `${reportsWait} ${candidate}`;
}

/** Remove the obsolete missing-check report after a definitive protection read.
 * @param {CheckTarget} target - Exact tip and checks */
function forgetMissing({ entry, items, mandatory }) {
  for (const item of new Set([entry, ...items])) {
    if (mandatory && item.checksWait) {
      delete item.checksWait.missingAt;
      delete item.checksWait.missingReason;
      delete item.checksWait.polledAt;
    } else {
      delete item.checksWait;
    }
    delete item.reason;
  }
}

/** Protected CI may disappear after a candidate started to wait.
 * @param {CheckReader} ready - Branch check reader
 * @param {CheckTarget} target - Exact tip and checks
 * @param {Clock} clock - Check completion time
 * @returns {Promise<boolean>} Whether this read satisfies the applicable checks */
async function checkTip(ready, target, clock) {
  const { lane, entry, candidate, named, grant, mandatory, selected } = target;
  try {
    return await ready(candidate, named, selected, {
      observe: observeChecks(lane, entry, { candidate, clock, named }),
      presenceOnly: named && !grant && !mandatory,
      protectedCI: mandatory,
    });
  } catch (error) {
    if (!(error instanceof NoRequiredChecks)) {
      throw error;
    }
    forgetMissing(target);
    if (!named || grant) {
      throw error;
    }
    if (mandatory) {
      const passed = await ready(candidate);
      if (!passed) {
        return false;
      }
    }
    return selected?.length
      ? ready(candidate, false, selected, {
          observe: observeChecks(lane, entry, { candidate, clock }),
        })
      : true;
  }
}

/** A mandatory failure fails the work, and a single candidate that only fails
 * on messages is rebuilt.
 * @param {CheckTarget} target - Exact tip and checks
 * @param {unknown} error - Failed read
 * @returns {boolean} Whether no approval request may answer it */
const callersToSettle = ({ mandatory, rebuild }, error) =>
  Boolean(mandatory && error instanceof RequiredCIFailed) ||
  Boolean(rebuild && error instanceof MessageCheckFailure);

/** Recheck protected reports and require success when the policy calls for it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned project
 * @param {CheckTarget} target - Exact tip and checks
 * @returns {Promise<boolean>} Whether this push must wait */
export async function holdChecks(ctx, project, target) {
  const { lane, entry, candidate, items, named, grant } = target;
  const waiting = waitingFor(target);
  let reason = waiting;
  let refused = false;
  try {
    const ready = await checkReader(ctx, project, lane.base);
    const passed = await checkTip(ready, target, ctx.clock);
    if (passed) {
      clearCheck(lane, entry);
      for (const item of items) {
        if (
          item.reason?.startsWith(selectedWait) ||
          item.reason?.startsWith(reportsWait)
        ) {
          delete item.reason;
        }
      }
      return false;
    }
  } catch (error) {
    refused = clearDefinitiveCheck(lane, entry, error) && grant;
    if (callersToSettle(target, error)) {
      throw error;
    }
    const why = onOneLine(failureText(error));
    const refusal = target.orchestrator
      ? 'The orchestrator may not approve this, so a person has to'
      : 'The standing approval does not apply, so a person has to approve this';
    reason = refused ? `${refusal}. ${why}` : `${waiting}. ${why}`;
  }
  // A definitive refusal outranks a report that is still missing.
  if (refused) {
    forgetMissing(target);
  } else if (keepMissingCheckWait(entry, ctx.clock)) {
    entry.reason ??= reason;
    return true;
  }
  recordWait(items, {
    reason,
    refused,
    named,
    candidate,
    now: ctx.clock.now(),
  });
  return true;
}

/** @param {Entry[]} items - Entries waiting for checks
 * @param {{reason:string,refused:boolean,named:boolean,candidate:string,now:number}} result - Outcome of the host read */
function recordWait(items, { reason, refused, named, candidate, now }) {
  for (const item of items) {
    item.reason = reason;
    if (refused) {
      item.unproven = item.candidate;
    } else if (named && item.checksWait?.candidate !== candidate) {
      item.checksWait = { candidate, since: now };
    }
  }
}
