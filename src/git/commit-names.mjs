import { conflict } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';
import { objectId } from '#executor/merge-work.mjs';
import {
  covers,
  othersMayWork,
  reachOf,
  sameAddress,
} from '#services/git-addresses.mjs';

import { parseRemote } from './remote.mjs';

/** @import {GitOptions,PublicationTarget} from '#executor/types.d.ts' */
/** @import {Services,Job} from '#services/types.d.ts' */
/** @typedef {Pick<Job,'id'|'createdBy'|'requesterPersonId'|'metadata'|'parentId'>} Origin */
/** @typedef {{services:Services,identity?:{email:string|null}|null,job?:Origin,source?:string}} Names */

/** Only the trusted queue can supply reviewed identities. A gate repair
 * copies just the reviewed tip.
 * @param {Origin} [job] - Job to publish
 * @returns {string[]} Revisions Git may read */
function reviewedRange(job) {
  if (job?.createdBy !== 'merge-queue') {
    return [];
  }
  const { mergeHead, reviewedBase } = job.metadata;
  if (!objectId.test(mergeHead)) {
    return [];
  }
  return objectId.test(reviewedBase)
    ? [mergeHead, `^${reviewedBase}`]
    : [`${mergeHead}^!`];
}

/** An agent can continue a job started by a person on the dashboard.
 * Its words need the same check as an orchestrator's new job.
 * @param {Services} services - Job records
 * @param {Origin} job - Recorded job
 * @returns {Promise<string|null>} Job that supplied the request */
async function agentSource(services, { createdBy, id }) {
  if (createdBy.startsWith('job:')) {
    return createdBy.slice(4);
  }
  if (createdBy.startsWith('token:') || createdBy === 'orchestrator') {
    // The lease has no relations. Read the stored, same-project edges,
    // including the independent follow-ups that have no parentId.
    const { relations = [] } = await services.jobs.get(id);
    return (
      relations.find(edge => edge.type === 'rerunOf')?.id ??
      relations.find(edge => ['parent', 'followUpOf'].includes(edge.type))
        ?.id ??
      null
    );
  }
  return null;
}

/** An integration has its own reviewed range, even if it has a parent.
 * @param {Origin} job - Recorded job
 * @returns {boolean} Whether Vespiary queued a fix itself */
const systemFix = ({ createdBy, metadata }) =>
  createdBy === 'review-autopilot' ||
  (createdBy === 'merge-queue' && !metadata.mergeHead);

/** Follow only system fixes automatically. A new human request replaces
 * the old one, even when it continues the same branch.
 * @param {Services} services - Trusted records
 * @param {Origin} [origin] - Job being published
 * @returns {Promise<string|undefined>} Whose own commits it may carry */
async function requester(services, origin) {
  let job = origin;
  let agent = false;
  const seen = new Set();
  while (job) {
    const { createdBy, requesterPersonId, metadata } = job;
    const direct = createdBy.startsWith('person:')
      ? createdBy.slice(7)
      : undefined;
    const id = direct ?? requesterPersonId;
    if (id) {
      if (
        !agent &&
        !metadata.tokenId &&
        (direct || createdBy.startsWith('passkey:'))
      ) {
        return id;
      }
      const shared = await othersMayWork(services, id);
      return shared ? undefined : id;
    }
    let source = job.parentId;
    if (!systemFix(job)) {
      agent = true;
      source = await agentSource(services, job);
    }
    if (!source || seen.has(source)) {
      return;
    }
    seen.add(source);
    [job] = await services.jobs.list({ ids: [source], limit: 1 });
  }
}

/** Read the original addresses, without mailmap substitutions or notes.
 * @param {GitOptions} options - Private repository
 * @param {string[]} revisions - Included and excluded commits
 * @returns {Promise<{email:string,role:string}[]>} Attributions */
async function namesIn(options, revisions) {
  if (!revisions.length) {
    return [];
  }
  const log = await git(
    [
      'log',
      '--no-show-signature',
      '--no-notes',
      '-z',
      '--format=%ae%x00%ce%x00%B',
      '--stdin',
    ],
    { ...options, input: `${revisions.join('\n')}\n` }
  );
  const fields = log.split('\0');
  if (fields.pop() !== '' || fields.length % 3) {
    throw conflict('Cannot read commit identities');
  }
  const names = [];
  for (let i = 0; i < fields.length; i += 3) {
    names.push(
      { email: fields[i], role: 'author' },
      { email: fields[i + 1], role: 'committer' }
    );
    for (const line of fields[i + 2].split(/\r?\n/)) {
      const trailer = /^\s*(co-authored-by|signed-off-by)\s*[:=]/i.exec(line);
      if (!trailer) {
        continue;
      }
      const role =
        trailer[1].toLowerCase() === 'signed-off-by'
          ? 'Signed-off-by'
          : 'co-author';
      for (const [, email] of line.matchAll(/<([^<>]+)>/g)) {
        names.push({ email, role });
      }
    }
  }
  return names;
}

/** Exclude only advertised branches. If a tip moved since the last fetch,
 * get its history in this private repository to recognize shared ancestors.
 * @param {GitOptions} options - Private repository
 * @param {string} source - Verified host
 * @param {string[]} tips - Advertised commits */
async function ensureTips(options, source, tips) {
  const found = await git(['cat-file', '--batch-check=%(objecttype)'], {
    ...options,
    input: `${tips.join('\n')}\n`,
  });
  const types = found.split('\n');
  const missing = tips.filter((_, i) => types[i] !== 'commit');
  if (missing.length) {
    await git(
      [
        '-c',
        'http.followRedirects=false',
        'fetch',
        '--no-tags',
        '--stdin',
        '--',
        source,
      ],
      { ...options, input: `${missing.join('\n')}\n` }
    );
  }
}

/** Check what this push introduces, separately for each batch member.
 * @param {GitOptions} options - Private repository
 * @param {Names} names - Directory and project identity
 * @param {{head:string,tips:string[],reviewed?:string[],url?:string}} range - New history and its trusted boundaries */
export async function assertNames(
  options,
  { services, identity, job, source },
  { head, tips, reviewed = reviewedRange(job), url }
) {
  const host = parseRemote(url ?? source ?? '')?.host;
  const all = await services.git.addressesOfPeople(null);
  const known = all.filter(
    a => !a.typed && (reachOf(a.host) === null || a.host === host)
  );
  if (!known.length) {
    return;
  }
  if (url) {
    await ensureTips(options, url, tips);
  }
  const incoming = await namesIn(options, [
    head,
    ...tips.map(tip => `^${tip}`),
  ]);
  const allowed = await namesIn(options, reviewed);
  // Only a profile checks who may put a personal address on it. The
  // executor.gitUser fallback gives no such permission.
  const bot = identity?.email;
  const own = await requester(services, job);
  for (const { email, role } of incoming) {
    const person = known.find(a => covers(a.email, email));
    if (!person) {
      continue;
    }
    if (role === 'Signed-off-by') {
      throw conflict(
        `Not pushed: only ${person.name} can add their Signed-off-by`
      );
    }
    if (
      person.personId === own ||
      (bot && sameAddress(bot, email)) ||
      allowed.some(
        a => a.role !== 'Signed-off-by' && sameAddress(a.email, email)
      )
    ) {
      continue;
    }
    throw conflict(
      `Not pushed: this commit names ${person.name} as its ${role}`
    );
  }
}

/** Only the host's branches count, never tags or the clone's tracking refs.
 * @param {GitOptions} options - Isolated push repository
 * @param {PublicationTarget} target - Verified destination
 * @param {string} refs - Advertisement from inspectBranch */
export async function assertPublishedNames(
  options,
  { names, commit: head, url },
  refs
) {
  if (!names) {
    return;
  }
  const tips = new Set();
  for (const line of refs.split('\n')) {
    const [oid, ref] = line.split('\t');
    if (ref?.startsWith('refs/heads/') && objectId.test(oid)) {
      tips.add(oid);
    }
  }
  await assertNames(options, names, { head, tips: [...tips], url });
}
