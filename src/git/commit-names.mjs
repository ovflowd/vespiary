import { conflict } from '#core/errors.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { git } from '#executor/git.mjs';
import { objectId } from '#executor/merge-work.mjs';
import {
  covers,
  othersMayWork,
  reachOf,
  sameAddress,
} from '#services/git-addresses.mjs';

import { matchesAccountHost } from './hosts.mjs';
import { parseRemote } from './remote.mjs';

/** @import {GitOptions,PublicationTarget} from '#executor/types.d.ts' */
/** @import {Services,Job} from '#services/types.d.ts' */
/** @import {VespiaryError} from '#core/errors.mjs' */
/** @import {PersonAddress} from '#services/git-addresses.mjs' */
/** @typedef {Pick<Job,'id'|'createdBy'|'requesterPersonId'|'metadata'|'parentId'>} Origin */
/** @typedef {{services:Services,identity?:{email:string|null}|null,job?:Origin,source?:string}} Names */
/** @typedef {{commit:string,email:string,role:string}} Name */
/** @typedef {Name & {people:PersonAddress[]}} Hit */

const SIGN_OFF = 'Signed-off-by';
const READ_CHUNK = 500;
/** @type {Record<string,string>} */
const ROLES = { 'signed-off-by': SIGN_OFF, 'co-authored-by': 'co-author' };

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

/** An unindented trailer line with the lines Git folds into it. */
const TRAILER =
  /^(co-authored-by|signed-off-by)[ \t]*:([^\n]*(?:\n[ \t]+[^\n]*)*)/gim;

/** @param {GitOptions} options - Private repository
 * @param {string[]} revisions - Included and excluded commits
 * @returns {Promise<Name[]>} Attributions */
async function namesIn(options, revisions) {
  if (!revisions.length) {
    return [];
  }
  const list = await git([...HARDENED_GIT, 'rev-list', '--stdin'], {
    ...options,
    input: `${revisions.join('\n')}\n`,
  });
  const commits = list.split('\n').filter(Boolean);
  /** @type {Name[]} */
  const names = [];
  // One answer of Git is limited in size, and a merge can bring in years.
  for (let i = 0; i < commits.length; i += READ_CHUNK) {
    const part = await readNames(options, commits.slice(i, i + READ_CHUNK));
    names.push(...part);
  }
  return names;
}

/** Hosts read an address as it is stored. Git's formats decode it by the
 * encoding the commit claims, which can hide it.
 * @param {GitOptions} options - Private repository
 * @param {string[]} commits - Exact commits
 * @returns {Promise<Name[]>} Attributions */
async function readNames(options, commits) {
  // One character for each byte, as the sizes count them.
  const raw = await git(['cat-file', '--batch'], {
    ...options,
    encoding: 'latin1',
    input: `${commits.join('\n')}\n`,
  });
  let at = 0;
  return commits.flatMap(commit => {
    const start = raw.indexOf('\n', at) + 1;
    const [id, type, size] = raw.slice(at, start).trim().split(' ');
    if (id !== commit || type !== 'commit') {
      throw conflict('Cannot read commit identities');
    }
    const end = start + Number(size);
    at = end + 1;
    return attributions(
      commit,
      Buffer.from(raw.slice(start, end), 'latin1').toString()
    );
  });
}

/** @param {string} commit - Its id
 * @param {string} text - The stored object
 * @returns {Name[]} Everybody it names */
const attributions = (commit, text) => {
  const end = text.indexOf('\n\n');
  const headers = end < 0 ? text : text.slice(0, end);
  const lines = [
    ...headers.matchAll(/^(author|committer) ([^\n]*)/gm),
    ...text.slice(headers.length).matchAll(TRAILER),
  ];
  return lines.flatMap(([, key, value]) =>
    Array.from(value.matchAll(/<([^<>]+)>/g), ([, email]) => ({
      commit,
      email,
      role: ROLES[key.toLowerCase()] ?? key,
    }))
  );
};

/** @param {GitOptions} options - Private repository
 * @param {string[]} tips - Advertised commits
 * @returns {Promise<string[]>} Those the clone has */
async function heldTips(options, tips) {
  const found = await git(['cat-file', '--batch-check=%(objecttype)'], {
    ...options,
    input: `${tips.join('\n')}\n`,
  });
  const types = found.split('\n');
  return tips.filter((_, i) => types[i] === 'commit');
}

/** A branch that moved since the last fetch can still hold the commits in
 * question below its tip.
 * @param {GitOptions} options - Isolated push repository
 * @param {string} source - Verified host
 * @param {string[]} tips - Advertised commits the clone lacks */
async function fetchTips(options, source, tips) {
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
    { ...options, input: `${tips.join('\n')}\n` }
  );
}

/** @param {GitOptions} options - Private repository
 * @param {Names} names - Directory and project identity
 * @param {string[]} reviewed - Reviewed range
 * @returns {Promise<(hit:Hit)=>boolean>} Whether a commit may name that person */
async function permitted(options, { services, identity, job }, reviewed) {
  const carried = await namesIn(options, reviewed);
  const own = await requester(services, job);
  const { gitUser } = await services.settings.get('executor');
  const bot = identity ? identity.email : gitUser.email;

  return ({ email, role, people }) => {
    const signs = role === SIGN_OFF;
    return (
      carried.some(
        item =>
          (item.role === SIGN_OFF) === signs && sameAddress(item.email, email)
      ) ||
      (!signs &&
        (people.some(person => person.personId === own) ||
          Boolean(bot && sameAddress(bot, email))))
    );
  };
}

/** A message can quote a sign-off, so only what Git reads as one counts. A
 * co-author counts on any line, since a host may credit it there.
 * @param {GitOptions} options - Private repository
 * @param {Hit} hit - Name found in a commit
 * @returns {Promise<boolean>} Whether the commit attributes something to it */
async function attributes(options, { commit, email, role }) {
  if (role !== SIGN_OFF) {
    return true;
  }
  const text = await git(['cat-file', 'commit', commit], options);
  const trailers = await git(
    ['interpret-trailers', '--parse', '--no-divider'],
    {
      ...options,
      input: text.slice(text.indexOf('\n\n') + 2),
    }
  );
  return attributions(commit, `\n\n${trailers}`).some(
    name => name.role === SIGN_OFF && name.email === email
  );
}

/** @param {Hit} hit - Name that must not be used
 * @param {boolean} candidate - Whether the merge queue made the commit
 * @returns {VespiaryError} What is wrong and how to go on */
const refusal = ({ commit, role, people: [{ name }] }, candidate) => {
  const what =
    role === SIGN_OFF
      ? `has a Signed-off-by that only ${name} can add`
      : `names ${name} as its ${role}`;
  const next = candidate
    ? 'The reviewed commits do not. Retry the entry to build it again. If that fails too, check the commit profile of the project'
    : `If ${name} made this commit, have them push it to the repository first. Otherwise run the job again without that name`;
  return conflict(`Commit ${commit.slice(0, 12)} ${what}. ${next}`);
};

/** Check what this push introduces, separately for each batch member.
 * @param {GitOptions} options - Private repository
 * @param {Names} names - Directory and project identity
 * @param {{head:string,tips:string[],reviewed?:string[],url?:string}} range - New history and its trusted boundaries */
export async function assertNames(
  options,
  names,
  { head, tips, reviewed = reviewedRange(names.job), url }
) {
  const repo = parseRemote(url ?? names.source ?? '');
  const all = await names.services.git.addressesOfPeople(null);
  const known = all.filter(
    ({ typed, host }) =>
      !typed &&
      (reachOf(host) === null ||
        (repo && matchesAccountHost(host, repo, 'ssh')))
  );
  if (!known.length) {
    return;
  }
  /** @param {string[]} hosted - Commits the host has
   * @returns {Promise<Hit[]>} People here whom new commits name */
  const named = async hosted => {
    const found = await namesIn(options, [
      head,
      ...hosted.map(tip => `^${tip}`),
    ]);
    return found.flatMap(name => {
      const people = known.filter(({ email }) => covers(email, name.email));
      return people.length ? [{ ...name, people }] : [];
    });
  };
  let held = tips;
  if (url) {
    held = await heldTips(options, tips);
  }
  let hits = await named(held);
  if (!hits.length) {
    return;
  }
  const allows = await permitted(options, names, reviewed);
  const missing = tips.filter(tip => !held.includes(tip));
  if (url && missing.length && !hits.every(allows)) {
    await fetchTips(options, url, missing);
    hits = await named(tips);
  }
  for (const hit of hits) {
    if (allows(hit)) {
      continue;
    }
    const real = await attributes(options, hit);
    if (real) {
      throw refusal(hit, reviewed.length > 0);
    }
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
