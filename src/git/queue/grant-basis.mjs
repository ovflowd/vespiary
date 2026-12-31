// Why a queue no longer lands on its own, in the words an owner reads.

import { hash } from 'node:crypto';

/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,GrantEnd} from './types.d.ts' */
/** @import {policyFor} from './policy.mjs' */

/** The versions of everything saved, which move with every change of it. */
const SAVED = 'project or queue settings';

/** Keeps of each part of the terms only enough to tell that it changed, so a
 * later read can name what ended a grant.
 * @param {Project} p - Git project
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue settings
 * @param {unknown[]} standing - What else decides what a grant may land
 * @returns {Record<string,string>} A digest by the name of each part */
export function grantBasis(p, policy, standing) {
  const {
    projectRevision,
    queueVersion,
    landingVersion,
    requiredChecks: _named,
    ...automation
  } = Object.assign({}, ...standing);
  const parts = {
    'repository address': p.source,
    'merge checks': policy.checks,
    'required GitHub checks': policy.requiredChecks,
    'check readers': policy.checkReaders,
    'merge method': policy.mergeMethod,
    'signature rule': policy.requireSignature,
    'rules for failing checks': [
      policy.allowBaselineFailures,
      policy.waitForRequiredCI,
      policy.pauseOnRedBase,
    ],
    'approval rule': [policy.approvalMode, policy.approvalHours],
    'repair or review settings': automation,
    [SAVED]: [projectRevision, queueVersion, landingVersion],
  };
  return Object.fromEntries(
    Object.entries(parts).map(([name, value]) => [
      name,
      hash('sha256', JSON.stringify(value ?? null), 'hex').slice(0, 8),
    ])
  );
}

/** @param {Record<string,string>} [before] - Parts the grant was given under
 * @param {Record<string,string>} [now] - Parts in force
 * @returns {string[]} What changed, the versions only if nothing says more */
function changed(before, now = {}) {
  if (!before) {
    return [];
  }
  const names = Object.keys(now).filter(name => before[name] !== now[name]);
  const named = names.filter(name => name !== SAVED);
  return named.length ? named : names;
}

/** A grant that ran out ended then, whatever happened to it afterwards.
 * @param {{until:number,actor?:string}} grant - As given
 * @param {number} now - Server time
 * @returns {GrantEnd|undefined} Nothing while it runs */
export const expiry = ({ until, actor }, now) =>
  until > now ? undefined : { why: 'expired', at: until, by: actor };

/** Turns what `underTerms` notes, which has no settings or clock, into the
 * reason. Stored once, so that a later change is not named too.
 * @param {GrantEnd|undefined} ended - What the queue records
 * @param {Record<string,string>} basis - Parts in force
 * @param {number} now - Server time
 * @returns {GrantEnd|undefined} The reason */
export function settled(ended, basis, now) {
  if (!ended?.until) {
    return ended;
  }
  const { until, by, basis: before } = ended;
  return (
    expiry({ until, actor: by }, now) ?? {
      why: 'settings',
      changed: changed(before, basis),
    }
  );
}

/** @param {Lane} lane - Queue after validating its grant
 * @param {Record<string,string>} basis - Parts in force
 * @param {number} now - Server time
 * @returns {GrantEnd|undefined} Why no grant is in force, as far as recorded */
export const grantEnd = ({ grant, grantEnded }, basis, now) =>
  grant ? expiry(grant, now) : settled(grantEnded, basis, now);
