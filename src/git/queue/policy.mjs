/** @import { RepoRef } from '../types.d.ts' */

import { hash } from 'node:crypto';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { validRepo } from '#services/issues/references.mjs';
import { outsideQueue } from '#services/work-base.mjs';
import { FOLDER_QUEUE } from '#web/lib/folder-queue.mjs';

import { qualifiedBranchName, queueAddress } from '../branches/work-target.mjs';
import { installationBase, relativeRepository } from '../hosts.mjs';
import { parseRemote, repositoryHost, repoWebUrl } from '../remote.mjs';
import { QUEUE_NAMESPACE } from './constants.mjs';
import { grantBasis } from './grant-basis.mjs';
import { leftBehind } from './legacy-lanes.mjs';
import { standingTerms } from './standing-terms.mjs';
import { group } from './summary.mjs';

/** @import {z} from 'zod' */
/** @import {landPolicy} from '#config/sections/merge-queue.mjs' */
/** @typedef {z.output<typeof landPolicy> & {bases:string[],retainedBase?:string,pendingBase?:string,missingDefault?:boolean}} EffectivePolicy */
/** @import { Lane, QueueSettingsContext } from './types.d.ts' */
/** @import { LandingChange } from '#services/decision-types.d.ts' */
/** @import { Project, Services } from '#services/types.d.ts' */
/** @import { GitAccount } from '../types.d.ts' */
/**
 * @param {string} s - Source or policy
 * @returns {string} The lowercase hexadecimal SHA-256 digest.
 */
export const digest = s => hash('sha256', s, 'hex');

/** @param {Project} p - Git project
 * @param {string} base - Queue branch
 * @returns {string} Persistent identity of the lane */
export const laneKey = (p, base) =>
  `queue:${digest(JSON.stringify([p.id, p.source, base]))}`;

/** @param {Project} p - Repository and default branch
 * @returns {string} Key for the last host observation of this shorthand */
export const defaultBranchKey = p =>
  digest(JSON.stringify([p.id, p.source, p.defaultBranch]));

/** Find stored lanes without adopting them or changing their address.
 * @param {QueueSettingsContext} ctx - Queue storage
 * @param {Project} p - Git project
 * @param {string} base - Exact lane address
 * @param {z.output<typeof landPolicy>} policy - Queue settings
 * @returns {Promise<boolean>} Whether this repository has the lane */
async function hasLane(ctx, p, base, policy) {
  const { kv } = ctx.services;
  const stored = await kv.get(QUEUE_NAMESPACE, laneKey(p, base));
  if (stored) {
    return true;
  }
  const formerKey = digest(JSON.stringify(pinnedTerms(p, base, policy)));
  const former = await kv.get(QUEUE_NAMESPACE, formerKey);
  if (former) {
    return true;
  }
  const older = await leftBehind(ctx, p, { base, formerKey });
  return older.some(lane => lane.base === base);
}

/** The project's queue settings with the branches it lands on.
 * @param {QueueSettingsContext} ctx - Queue settings
 * @param {Project} p - Git project
 * @returns {Promise<EffectivePolicy>}
 * Effective policy with the selected base branches resolved.
 */
export async function policyFor(ctx, p) {
  const defaults = await ctx.services.settings.get('mergeQueue');
  const policy = resolveQueue(defaults, p.providerOverrides);
  if (policy.baseBranches.length) {
    return { ...policy, bases: [...new Set(policy.baseBranches)] };
  }
  const { defaultBranch } = p;
  if (!defaultBranch) {
    return { ...policy, bases: [] };
  }
  if (defaultBranch.startsWith('origin/')) {
    const fallback = defaultBranch.slice('origin/'.length);
    const hosted = await ctx.services.kv.get(
      'merge.default-branch',
      defaultBranchKey(p)
    );
    const base = hosted === fallback ? fallback : defaultBranch;
    const other = base === fallback ? defaultBranch : fallback;
    const retained = await hasLane(ctx, p, other, policy);
    return {
      ...policy,
      bases: [base],
      retainedBase: retained ? other : undefined,
      pendingBase: hosted === undefined ? fallback : undefined,
      missingDefault: hosted === null,
    };
  }
  const branch = qualifiedBranchName(defaultBranch);
  if (branch !== defaultBranch) {
    const stored = await hasLane(ctx, p, defaultBranch, policy);
    if (stored) {
      return { ...policy, bases: [defaultBranch] };
    }
  }
  return { ...policy, bases: [branch] };
}

/** @param {EffectivePolicy} policy - Queue settings
 * @returns {string[]} Addresses for controls and worker passes */
export const laneBases = ({ bases, retainedBase }) =>
  retainedBase ? [...bases, retainedBase] : bases;

export const VERIFYING_TARGET =
  'Waiting for the host to verify the default branch';

/** Resolve automatic enrollment from the checkout and host observation.
 * @param {EffectivePolicy} policy - Queue settings
 * @param {string|undefined} branch - Proven checkout branch
 * @returns {{address?:string,reason?:string,pending?:boolean}} Enrollment target or explanation */
function defaultEnrollmentTarget(policy, branch) {
  if (
    policy.enabled &&
    policy.pendingBase &&
    branch &&
    [policy.pendingBase, ...policy.bases].includes(branch)
  ) {
    return { reason: VERIFYING_TARGET, pending: true };
  }
  const bases = policy.missingDefault ? [] : policy.bases;
  return {
    address: queueAddress(bases, branch),
    reason: outsideQueue(branch, bases),
  };
}

/** @typedef {{services:QueueSettingsContext['services'] & {jobs:Pick<Services['jobs'],'get'|'workBases'|'workRoot'>}}} EnrollmentContext */

/** Look for an earlier entry in the durable review series on this exact lane.
 * @param {EnrollmentContext} ctx - Queue and job history
 * @param {Project} p - Git project
 * @param {{policy:EffectivePolicy,base:string}} target - Retained lane and settings
 * @param {string} id - Replacement work
 * @returns {Promise<{automatic?:boolean}|undefined>} Lane choices if the work replaces an entry */
async function retainedReplacement(ctx, p, { policy, base }, id) {
  const { kv, jobs } = ctx.services;
  const root = await jobs.workRoot(id);
  if (root === id) {
    return;
  }
  const key = laneKey(p, base);
  const formerKey = digest(JSON.stringify(pinnedTerms(p, base, policy)));
  /** @type {Lane|undefined} */
  const stored = await kv.get(QUEUE_NAMESPACE, key);
  const older = await leftBehind(ctx, p, { base, formerKey });
  const lanes = [...(stored ? [stored] : []), ...older].filter(
    lane => lane.base === base
  );
  for (const lane of lanes) {
    for (const entry of lane.entries) {
      if (entry.id >= id || group(entry) === 'Retired') {
        continue;
      }
      try {
        const predecessor = await jobs.workRoot(entry.id);
        if (predecessor === root) {
          const used = lanes.filter(row => [key, formerKey].includes(row.key));
          const flags = used.length ? used : lanes.slice(0, 1);
          return {
            automatic: flags.find(row => row.automatic !== undefined)
              ?.automatic,
          };
        }
      } catch (error) {
        if (!hasErrorCode(error, 'E_NOT_FOUND')) {
          throw error;
        }
      }
    }
  }
}

/** Resolve approval submission and pickup against the same checkout identity.
 * @param {EnrollmentContext} ctx - Queue and job history
 * @param {Project} p - Git project
 * @param {string} id - Approved work
 * @returns {Promise<ReturnType<typeof defaultEnrollmentTarget> & {policy:EffectivePolicy,builtFor?:string,retained?:{automatic?:boolean}}>}
 * The enrollment target, policy and any retained lane choices.
 */
export async function enrollmentTarget(ctx, p, id) {
  const policy = await policyFor(ctx, p);
  const bases = await ctx.services.jobs.workBases(p, [id]);
  const builtFor = bases.get(id);
  const target = defaultEnrollmentTarget(policy, builtFor);
  const { retainedBase } = policy;
  if (
    policy.enabled &&
    p.pushBranches &&
    !target.address &&
    !target.pending &&
    retainedBase &&
    queueAddress([retainedBase], builtFor)
  ) {
    const retained = await retainedReplacement(
      ctx,
      p,
      { policy, base: retainedBase },
      id
    );
    if (retained) {
      return { policy, builtFor, address: retainedBase, retained };
    }
  }
  return { ...target, policy, builtFor };
}

/** Whether approved work joins the queue by itself. Autopilot asks for that
 * unless its project says no, other reviews only where it is turned on.
 * @param {Project} p - Git project
 * @param {{queueReviewedWork:boolean}} policy - Its queue settings
 * @param {boolean} [autopilot] - Whether autopilot approved the work
 * @returns {boolean} True if approved work joins without a person.
 */
export function joinsByItself(p, policy, autopilot) {
  const own = /** @type {{queueReviewedWork?:boolean}|undefined} */ (
    p.providerOverrides.mergeQueue
  );
  return (
    policy.queueReviewedWork ||
    Boolean(autopilot && own?.queueReviewedWork !== false)
  );
}
/** @param {QueueSettingsContext} ctx - Queue settings
 * @param {Project} p - Git project
 * @param {EffectivePolicy} policy - Its queue settings
 * @returns {Promise<unknown[]>} What else decides what a grant may land */
async function grantTerms(ctx, p, policy) {
  /** @type {unknown[]} */
  let standing = [];
  if (policy.approvalMode !== 'per-entry') {
    const swarm = await ctx.services.settings.get('swarm');
    let revisions;
    if (policy.approvalMode === 'automatic') {
      revisions = await ctx.services.settings.ruleRevisions();
    }
    standing = standingTerms(
      policy,
      swarm,
      p.providerOverrides.review,
      revisions
    );
  }
  if (policy.approvalMode === 'automatic') {
    // Restoring an earlier policy must never revive an indefinite grant,
    // even if the queue was disabled between two passes.
    const { settings } = ctx.services;
    const queue = await settings.entry('mergeQueue');
    const landing = await settings.entry('landing');
    standing.push({
      projectRevision: p.revision,
      queueVersion: queue.version,
      landingVersion: landing.version || undefined,
    });
  }
  if (policy.requiredChecks !== undefined) {
    standing.push({ requiredChecks: policy.requiredChecks });
  }
  return standing;
}
/** @param {Project} p - Git project
 * @param {{queueReviewedWork:boolean}} policy - Queue settings
 * @param {{automatic?:boolean}|undefined} lane - Per-lane choice
 * @param {boolean} [autopilot] - Whether autopilot approved the work
 * @returns {boolean} Whether the lane accepts automatic enrollment */
export const acceptsEnrollment = (p, policy, lane, autopilot) =>
  lane?.automatic ?? joinsByItself(p, policy, autopilot);

/** @param {Project} p - Git project
 * @param {string} base - Stored lane address
 * @param {z.output<typeof landPolicy>} policy - Queue settings
 * @returns {unknown[]} Terms also used for the former storage key */
function pinnedTerms(p, base, policy) {
  return [
    'pinned-v1',
    p.id,
    p.source,
    base,
    policy.requireSignature,
    policy.checks,
    policy.mergeMethod,
    policy.allowBaselineFailures,
    policy.waitForRequiredCI,
    policy.pauseOnRedBase,
    policy.approvalMode,
    policy.approvalHours,
  ];
}

/** `key` names the queue of one remote branch, whatever its settings. `terms`
 * stands for the settings that decide what may land, so an approval or a check
 * result can only count under those it was given under. `formerKey` is the
 * digest that releases up to 0.3.0-rc.5 stored the queue under. It leaves out
 * what counts for a standing grant alone and must stay the same.
 * @param {QueueSettingsContext} ctx - Queue settings
 * @param {Project} p - Git project
 * @param {string} [target] - Requested branch
 * @returns {Promise<{ policy: EffectivePolicy; key: string; terms: string; formerKey: string; base: string; basis: Record<string,string>; }>}
 * Current and legacy keys plus the terms used to compare decisions.
 */
export async function laneFor(ctx, p, target) {
  const policy = await policyFor(ctx, p);
  const addresses = laneBases(policy);
  const base =
    target === undefined
      ? policy.bases[0]
      : (addresses.find(address => address === target) ??
        queueAddress(addresses, qualifiedBranchName(target)));
  // No setting of the queue can change this, so it comes before those.
  if (p.sourceKind === 'path') {
    throw conflict(FOLDER_QUEUE);
  }
  if (p.sourceKind !== 'git' || !p.pushBranches || !policy.enabled || !base) {
    throw conflict(
      'Enable the Git merge queue and branch pushes and choose a configured base'
    );
  }
  const key = laneKey(p, base);
  const pinned = pinnedTerms(p, base, policy);
  const formerKey = digest(JSON.stringify(pinned));
  const standing = await grantTerms(ctx, p, policy);
  const { checkSteps } = p.providerOverrides;
  const terms = digest(
    JSON.stringify([
      ...pinned,
      ...standing,
      ...(policy.checkReaders?.length ? [policy.checkReaders] : []),
      // As stored, so that a list nobody can read binds approvals too.
      ...(checkSteps === undefined ? [] : [{ checkSteps }]),
    ])
  );

  const basis = grantBasis(p, policy, standing);

  return { policy, key, terms, formerKey, base, basis };
}
/** A page of the host is a convenience, so a source that cannot be read has none.
 * @param {string} source - Repository URL
 * @returns {RepoRef | null} Null when no supported remote can be resolved.
 */
const remoteOf = source => {
  try {
    return parseRemote(source);
  } catch {
    return null;
  }
};

/**
 * @param {string} source - Repository URL
 * @returns {string | null}
 * The host's commit-page URL prefix, or null when unavailable.
 */
export function commitRoot(source) {
  const repo = remoteOf(source);
  if (!repo || !/^[-.a-z0-9]+$/.test(repositoryHost(repo.host))) {
    return null;
  }
  const path =
    /** @type {Record<string,string>} */ ({
      'bitbucket.org': 'commits',
      'gitlab.com': '-/commit',
    })[repo.host] ?? 'commit';

  return `${repoWebUrl(repo)}/${path}/`;
}

/** @typedef {'github'|'gitlab'|'gitea'|'bitbucket'} WebKind */
/** @typedef {{kind:WebKind,host:string,url:string}} RepositoryPage */

/** How each kind of host shows all that the commit `HEAD` adds to `BASE`.
 * Bitbucket names the newer one first and opens on the commits otherwise.
 * @type {Record<WebKind,string>} */
const comparisons = {
  github: 'compare/BASE...HEAD',
  gitlab: '-/compare/BASE...HEAD',
  gitea: 'compare/BASE...HEAD',
  bitbucket: 'branches/compare/HEAD..BASE#diff',
};

/** Hosts whose kind needs no connected account.
 * @type {Map<string,{kind:WebKind,host:string}>} */
const publicHosts = new Map([
  ['github.com', { kind: 'github', host: 'GitHub' }],
  ['gitlab.com', { kind: 'gitlab', host: 'GitLab' }],
  ['bitbucket.org', { kind: 'bitbucket', host: 'Bitbucket' }],
  ['codeberg.org', { kind: 'gitea', host: 'Codeberg' }],
  ['gitea.com', { kind: 'gitea', host: 'Gitea' }],
]);

/** Names that public hosts serve SSH under where port 22 is closed. */
const sshNames = new Map([
  ['altssh.gitlab.com', 'gitlab.com'],
  ['altssh.bitbucket.org', 'bitbucket.org'],
]);

/**
 * @param {string} host - Host, maybe with a port
 * @returns {string} The host name without a trailing numeric port.
 */
const withoutPort = host => host.replace(/:\d+$/, '');

/** @param {{kind:WebKind,host:string}} site - Kind and name of the host
 * @param {string} base - Address of the host
 * @param {string} path - Repository on it
 * @returns {RepositoryPage|null} Nothing for a path that this host cannot have */
const pageOf = ({ kind, host }, base, path) => {
  if (!validRepo(path) || (kind !== 'gitlab' && path.split('/').length !== 2)) {
    return null;
  }
  const { origin, pathname } = new URL(base);

  return {
    kind,
    host,
    url: `${origin}${pathname.replace(/\/+$/, '')}/${path}`,
  };
};

/** Where people read a repository, from its source and the hosts Vespiary knows.
 * @param {string} source - Repository URL
 * @param {Pick<GitAccount,'host'|'hostType'|'apiUrl'|'connection'>[]} [accounts] - Connected accounts, which tell the kind and address of other hosts
 * @returns {RepositoryPage|null} Nothing for a local source, an unknown host or two that match */
export function repositoryPage(source, accounts = []) {
  const repo = remoteOf(source);
  if (!repo) {
    return null;
  }
  const ssh = repo.transport === 'ssh';
  // The port of an SSH address says nothing about the pages.
  const host = ssh ? withoutPort(repo.host) : repo.host;
  const name = repositoryHost((ssh && sshNames.get(host)) || host);
  const known = publicHosts.get(name);
  if (known) {
    return pageOf(known, `https://${name}`, repo.path);
  }
  /** @type {Map<string,RepositoryPage>} */
  const pages = new Map();
  for (const account of accounts) {
    const { hostType: kind } = account;
    const base = URL.parse(installationBase(account));
    if (kind === 'generic' || !base) {
      continue;
    }
    // Only web addresses hold the folder that a host is installed under.
    const here = withoutPort(base.host) === host ? repo.path : null;
    const path = ssh ? here : relativeRepository(base.href, repo);
    const page = path && pageOf({ kind, host: base.host }, base.href, path);
    if (page) {
      pages.set(`${page.kind} ${page.url}`, page);
    }
  }
  const [page] = pages.values();

  return pages.size === 1 ? page : null;
}

/** The page of a project's repository. Its own account counts before others of
 * the same host.
 * @param {{services: Pick<Services,'git'>}} ctx - Connected accounts
 * @param {Pick<Project,'id'|'source'>} p - Git project
 * @returns {Promise<RepositoryPage|null>} Nothing when no host shows it */
export async function projectPage({ services }, { id, source }) {
  const known = repositoryPage(source);
  if (known) {
    return known;
  }
  const accounts = await services.git.listAccounts();
  const mapping = await services.git.getMapping(id);
  const own = accounts.filter(account => account.id === mapping?.accountId);

  return repositoryPage(source, own) ?? repositoryPage(source, accounts);
}

/** The sibling of `commitRoot` for all that a landing adds. A commit page shows
 * one commit only.
 * @param {RepositoryPage|null} page - Repository on its host
 * @param {{base?:string,head?:string}} range - Complete commit ids from the queue's own entry
 * @returns {LandingChange|null} Nothing without a host or with anything but complete ids */
export function comparison(page, { base = '', head = '' }) {
  if (
    !page ||
    base.length !== head.length ||
    ![base, head].every(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))
  ) {
    return null;
  }
  const path = comparisons[page.kind]
    .replace('BASE', base)
    .replace('HEAD', head);

  return { host: page.host, url: `${page.url}/${path}` };
}
