import { MINUTE_MS } from '#core/constants.mjs';
import { onOneLine } from '#core/text.mjs';

import { requiredCheckReader } from '../required-reader.mjs';
import { digest } from './policy.mjs';
import { failureText } from './summary.mjs';

/** @import { CheckReader } from '../required-reader.mjs' */
/** @import { Observation, Requirement } from '../required-ci.mjs' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */

const hint =
  'Run its workflow on pushes to vespiary/** and vespiary-* branches.';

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
 * @param {Entry} entry - Leader of the tested work
 * @param {{candidate:string,now:number,named?:boolean}} target - Exact tip and grant requirement
 * @returns {(result:Observation)=>void} Record absence only after a complete read */
export function observeChecks(lane, entry, { candidate, now, named }) {
  return ({ missing, reported, any }) => {
    remember(lane, reported);
    if (!missing.length) {
      if (entry.checksWait?.missingAt !== undefined) {
        delete entry.reason;
        delete entry.checksWait.missingAt;
      }
      return;
    }
    if (entry.checksWait?.candidate !== candidate) {
      entry.checksWait = { candidate, since: now };
    }
    const wait = entry.checksWait;
    if (named) {
      wait.protected = true;
    }
    if (
      any ||
      now - wait.since >= 5 * MINUTE_MS ||
      wait.missingAt !== undefined
    ) {
      wait.missingAt = now;
      entry.reason = `Required check not reported for ${candidate}: ${names(missing)}. ${hint}`;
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
        await read(candidate, true, selected, ({ reported }) =>
          remember(lane, reported)
        );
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
        alertTitle: 'Required check unseen on candidate branches',
        text: `${lane.name}/${lane.base} has never seen this required check on a candidate branch: ${names(unseen)}. ${hint}`,
      },
    });
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} project - Pinned remote
 * @param {string} base - Protected branch
 * @returns {Promise<CheckReader>}
 * The check reader scoped to the selected project and base.
 */
export const checkReader = (ctx, project, base) =>
  (ctx.requiredChecks ?? requiredCheckReader)(ctx, project, base);
