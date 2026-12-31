import { hasErrorCode } from '#core/errors.mjs';
import { personPrincipal, tokenPrincipal } from '#services/audit.mjs';
import { startedByItself } from '#services/queue/self-started.mjs';

import { group } from './queue/summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './queue/merge.mjs' */
/** @typedef {Pick<Entry,'id'|'author'|'requester'>} Named */

const PASSKEY = 'passkey:';
// The server's own socket: who runs the CLI there is not named.
const SOCKET = new Set(['cli', 'cli:mcp']);

/** @param {string|undefined} name - Caller
 * @returns {boolean} Whether it is one person of the directory */
const isPerson = name => Boolean(name?.startsWith('person:'));

/** Nobody can tell which person used a passkey that is gone.
 * @param {string} name - Recorded caller
 * @returns {boolean}
 * True for a signer name that identifies only an unavailable passkey.
 */
const isUnknown = name => name.startsWith(PASSKEY);

/** The dashboard records some jobs under the name of the passkey, and their
 * person next to it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Job,'createdBy'|'requesterPersonId'>} job - Any job
 * @returns {Promise<string[]>} Who asked for it */
const creators = async (ctx, { createdBy, requesterPersonId }) => {
  const person = requesterPersonId && `person:${requesterPersonId}`;
  if (!isUnknown(createdBy)) {
    return person ? [createdBy, person] : [createdBy];
  }
  if (person) {
    return [person];
  }
  const passkeys = await ctx.services.webSessions.listCredentials();
  const people = passkeys.flatMap(({ userLabel, personId }) =>
    personId && createdBy === PASSKEY + userLabel ? [`person:${personId}`] : []
  );
  return people.length ? people : [createdBy];
};

/** A program acts for its person: what a token of theirs queued or asked for
 * is their own work, also once the token is gone from their list.
 * @param {ModuleContext} ctx - Daemon
 * @param {unknown} token - The id of a token, if a program did it
 * @returns {Promise<string|undefined>} Whose token it is, as `person:<id>` */
const personBehind = async (ctx, token) => {
  const id = typeof token === 'string' ? tokenPrincipal(token) : null;
  if (!id) {
    return undefined;
  }
  const people = await ctx.services.tokens.peopleBehind(id);
  const person = personPrincipal(people?.[0]);
  return person ? `person:${person}` : undefined;
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Job['metadata']} metadata - What the queue noted of a job
 * @returns {Promise<(string|undefined)[]>} Whose token queued it, whom it was
 * queued for (a program's person, or everyone who wrote its task), and who
 * reported the bugs it fixes */
const askers = async (ctx, { tokenId, askedFor, filedFor }) => {
  const behind = await personBehind(ctx, tokenId);
  const named = [askedFor].flat().flatMap(id => (id ? [`person:${id}`] : []));
  // A client can send the field along with a job.
  const filers = Array.isArray(filedFor)
    ? filedFor.filter(by => typeof by === 'string')
    : [];
  return [behind, ...named, ...filers];
};

/** @param {ModuleContext} ctx - Daemon
 * @param {string} id - Job, which the history may no longer have
 * @returns {Promise<Job|null>} The job */
const find = async (ctx, id) => {
  try {
    const job = await ctx.services.jobs.get(id);
    return job;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return null;
  }
};

/** @param {Job} job - Any job
 * @returns {unknown[]} The jobs it continues, repairs or repeats */
const continued = ({ parentId, autopilot, metadata }) => [
  parentId,
  autopilot?.root,
  metadata.rerunOf,
  metadata.retryOf,
  metadata.fixOf,
];

/** @param {Job} job - Any job
 * @returns {unknown[]} Those, and the jobs that filed the bugs it fixes */
const sources = job => {
  const { filedBy } = job.metadata;
  return [...continued(job), ...(Array.isArray(filedBy) ? filedBy : [])];
};

/** Everyone the stored records name as an author or requester of queued work.
 * A fix round, a repair or a rerun carries another name than the work it
 * continues, so the search goes back to where that began.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'entries'>} lane - Current queue
 * @param {Named} entry - Queued work
 * @param {string} [token] - The token that queues it, if a program does
 * @returns {Promise<string[]>} Each person as `person:<id>`, and passkeys nobody can place */
export const contributors = async (ctx, { entries }, entry, token) => {
  const rows = new Map(entries.map(row => [row.id, row]));
  // Whoever asks an agent to fix failed work did not write that work.
  const fixes = new Set(entries.map(row => row.fix));
  const program = await personBehind(ctx, token);
  const requester = program ?? entry.requester;
  /** @type {(string|undefined)[]} */
  const names = [entry.requester, program];
  /** @type {Set<unknown>} */
  const jobs = new Set([entry.id]);
  for (const id of jobs) {
    if (typeof id !== 'string') {
      continue;
    }
    const row = rows.get(id);
    // Whoever queues the same work again takes the place of who did before.
    if (id !== entry.id || !isPerson(requester)) {
      names.push(row?.requester, ...(row?.people ?? []));
    }
    const job = await find(ctx, id);
    if (!job) {
      names.push(id === entry.id ? entry.author : row?.author);
      continue;
    }
    if (job.kind !== 'review' && !fixes.has(id)) {
      const by = await creators(ctx, job);
      const more = await askers(ctx, job.metadata);
      names.push(...by, ...more);
    }
    for (const source of sources(job)) {
      jobs.add(source);
    }
  }
  return [...new Set(names)].flatMap(name =>
    name && (isPerson(name) || isUnknown(name)) ? [name] : []
  );
};

/** Also the job whose agent started it, and what it follows up or is a sub-job
 * of. Work asked for by one person can go on under another name that way.
 * @param {Job} job - Any job
 * @returns {unknown[]} Every job it comes from */
const comesFrom = job => [
  ...sources(job),
  job.createdBy.match(/^job:(.+)/)?.[1],
  ...(job.relations ?? [])
    .filter(({ type }) => type === 'parent' || type === 'followUpOf')
    .map(({ relatedId }) => relatedId),
];

/** The orchestrator's own token is nobody's on purpose: it acts on its own, or
 * notes whom it acts for.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Token that queued work
 * @returns {Promise<boolean>} Whether it cannot say for whom */
const namesNobody = async (ctx, id) => {
  const behind = await ctx.services.tokens.peopleBehind(id);
  if (!behind || behind[0]) {
    return !behind;
  }
  const { role } = await ctx.services.tokens.get(id);
  return role !== 'orchestrator';
};

/** @param {Job} job - Any job
 * @returns {string[]} Who queued it over the server's socket, and whoever ran it
 * again, as they were named then */
const queuers = ({ createdBy, metadata }) => [
  ...(SOCKET.has(createdBy) ? [createdBy] : []),
  ...(Array.isArray(metadata.requeuedBy) ? metadata.requeuedBy : []),
];

/** What a role token queued names nobody, also once it is converted: the queue
 * keeps the token's id on the job, or its name on the entry.
 * @param {Awaited<ReturnType<ModuleContext['services']['tokens']['converted']>>} converted - Tokens
 * that were role tokens
 * @param {Job} job - Any job
 * @param {Set<string|undefined>} programs - Who queued the entries
 * @returns {boolean} Whether one of them may have queued it before then */
const fromOldToken = (converted, job, programs) =>
  converted.some(
    ({ id, label, convertedAt }) =>
      job.createdAt <= convertedAt &&
      (job.metadata.tokenId === id || programs.has(`token:${label}`))
  );

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Any job
 * @returns {Promise<{names:(string|undefined)[],queuedBy:string[],unsaid:boolean,outside?:boolean}>}
 * Who asked for it, its `queuers`, whether a token that did cannot say for
 * whom, and whether it works on an issue that anybody may have written */
const askedForJob = async (ctx, job) => {
  if (job.kind === 'review') {
    return { names: [], queuedBy: [], unsaid: false };
  }
  const by = await creators(ctx, job);
  const more = await askers(ctx, job.metadata);
  const names = [...by, ...more];
  const queuedBy = queuers(job);
  const outside = job.metadata.issueTask === true;
  const id = tokenPrincipal(String(job.metadata.tokenId ?? ''));
  // Vespiary's own agent stays nobody after its token is pruned.
  if (!id || job.metadata.byOrchestrator) {
    return { names, queuedBy, unsaid: false, outside };
  }
  const unsaid = await namesNobody(ctx, id);
  return { names, queuedBy, unsaid, outside };
};

/** Everyone who asked for the work or for anything it comes from. Unlike
 * `contributors`, whoever asked an agent to fix failed work counts too.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'entries'>} lane - Current queue
 * @param {Entry[]} parts - The work and what lands with it
 * @returns {Promise<{names:string[],known:boolean,queuedBy:string[],outside:boolean}>}
 * Each person as `person:<id>` and passkeys nobody can place, whether that is
 * all of them, the `queuers` of those jobs, and whether any of them works on an
 * issue that anybody may have written */
export const askedBy = async (ctx, lane, parts) => {
  /** @type {(string|undefined)[]} */
  const names = [];
  for (const part of parts) {
    let { people } = part;
    if (!people) {
      people = await contributors(ctx, lane, part);
    }
    names.push(part.requester, ...people);
  }
  /** @type {Set<unknown>} */
  const jobs = new Set(parts.map(part => part.id));
  let known = true;
  let outside = false;
  /** @type {string[]} */
  const queuedBy = [];
  const converted = await ctx.services.tokens.converted();
  const programs = new Set(parts.map(part => part.requester));
  for (const id of jobs) {
    if (typeof id !== 'string') {
      continue;
    }
    const job = await find(ctx, id);
    if (!job) {
      known = false;
      continue;
    }
    const asked = await askedForJob(ctx, job);
    names.push(...asked.names);
    queuedBy.push(...asked.queuedBy);
    known &&= !asked.unsaid && !fromOldToken(converted, job, programs);
    outside ||= Boolean(asked.outside);
    for (const source of comesFrom(job)) {
      jobs.add(source);
    }
  }
  const people = [...new Set(names)].flatMap(name =>
    name && (isPerson(name) || isUnknown(name)) ? [name] : []
  );
  return { names: people, known, queuedBy, outside };
};

/** @param {Pick<Entry,'author'|'requester'|'people'>} entry - Queued work
 * @param {string} actor - A person
 * @returns {string|undefined} What makes it their own work, for a sentence */
export const ownPart = ({ author, requester, people }, actor) => {
  if (requester === actor) {
    return 'You queued this work';
  }
  if (author === actor) {
    return 'You wrote this work';
  }
  if (people?.includes(actor)) {
    return 'This continues work you queued or wrote';
  }
  return (people ?? [author ?? '']).some(isUnknown)
    ? 'Nobody can tell whether you wrote this work'
    : undefined;
};

/** Entries from before the queue kept these names get them now.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Leased queue */
export const nameContributors = async (ctx, lane) => {
  for (const entry of lane.entries) {
    if (!entry.people && group(entry) !== 'Retired') {
      entry.people = await contributors(ctx, lane, entry);
    }
  }
};

/** A release from before the mark left it off what continued such work, so
 * every job back to the start is asked.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} start - Job of an entry
 * @returns {Promise<boolean>} Whether Vespiary started it, also where the
 * history no longer has the job */
const comesFromItself = async (ctx, start) => {
  /** @type {Set<unknown>} */
  const jobs = new Set([start]);
  for (const id of jobs) {
    if (typeof id !== 'string') {
      continue;
    }
    const job = await find(ctx, id);
    if (!job) {
      if (id === start) {
        return true;
      }
      continue;
    }
    if (startedByItself(job)) {
      return true;
    }
    const agent = job.createdBy.match(/^job:(.+)/)?.[1];
    for (const source of [...continued(job), agent]) {
      jobs.add(source);
    }
  }
  return false;
};

/** An entry from before the mark, or one an older member wrote, gets it here,
 * before anything can land it.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Leased queue */
export const markSelfStarted = async (ctx, lane) => {
  for (const entry of lane.entries) {
    if (entry.selfStarted === undefined) {
      entry.selfStarted = await comesFromItself(ctx, entry.id);
    }
  }
};
