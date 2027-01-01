import { isVespiaryError } from '#core/errors.mjs';
import {
  recentSubjects,
  typedHistory,
  workMessage,
} from '#executor/commit-subject.mjs';
import { git } from '#executor/git.mjs';
import { agentIdentity } from '#providers/agent-identity.mjs';

import { messageCheck, MessageCheckFailure } from '../required-ci.mjs';
import { resetEntry } from './edit-entry.mjs';
import { regressions } from './evidence.mjs';
import { forPerson } from './failure-cause.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Entry,Lane,QueuePosition} from './types.d.ts' */

/** Only identified message checks qualify for a deterministic retry.
 * @param {Entry} entry - Checked candidate
 * @param {string[][]} checks - Project commands
 * @returns {boolean} Whether every regression concerns commit messages */
function messagesOnly(entry, checks) {
  const failed = regressions(entry.baseline ?? [], entry.results ?? []);
  return (
    failed.length > 0 &&
    failed.every(i => messageCheck.test(checks[i - 1].join(' ')))
  );
}

/** A trailer alone is no proof. Match the exact commit the executor recorded
 * making for this project before changing a single subject.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - Queue repository
 * @param {Job} source - Reviewed job
 * @param {Entry} entry - Range about to be integrated
 * @returns {Promise<{title:string,subjects:Record<string,string>}>} Squash message and replacements keyed by original object id */
export async function subjectsFor(ctx, options, source, entry) {
  const { head, base, reviewedBase } = entry;
  const recent = await git(recentSubjects(String(base)), options);
  const typed = entry.messageRetry || typedHistory(recent);
  const title = workMessage(sourceMessage(source), typed);
  /** @type {Record<string,string>} */
  const subjects = {};
  if (!reviewedBase) {
    return { title, subjects };
  }
  const log = await git(
    [
      'log',
      '--no-show-signature',
      '--no-merges',
      '-z',
      '--format=%H%x00%(trailers:key=Vespiary-Job,valueonly,separator=%x2C)',
      `${reviewedBase}..${head}`,
    ],
    options
  );
  const fields = log.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const commit = fields[i];
    const id = fields[i + 1];
    if (!/^j_[a-z0-9]+$/.test(id)) {
      continue;
    }
    const job = await recordedJob(ctx, source, id);
    if (
      job?.projectId !== source.projectId ||
      job.metadata.committed !== true ||
      job.metadata.commit !== commit
    ) {
      continue;
    }
    const original = job.metadata.subjectBody;
    if (typeof original !== 'string') {
      continue;
    }
    const [first] = original.split('\n');
    const [replacement] = workMessage(first, typed).split('\n');
    if (first !== replacement) {
      subjects[commit] = replacement;
    }
  }
  return { title, subjects };
}

/** Discard stale evidence and decisions. A second failure cannot be fixed
 * by an agent editing the tree.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Failed candidate
 * @param {string[][]} [checks] - Local commands, absent for a confirmed host failure
 * @returns {boolean} Whether a fresh integration is scheduled */
export function retryMessages(lane, entry, checks) {
  if (checks && !messagesOnly(entry, checks)) {
    return false;
  }
  if (entry.messageRetry || entry.repair || entry.stackedOn) {
    throw forPerson(
      'Commit message checks still fail. Check the project rules and the original commits before retrying.'
    );
  }
  lane.entries[lane.entries.indexOf(entry)] = {
    ...resetEntry(entry),
    messageRetry: true,
    solo: true,
  };
  return true;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Job} source - Reviewed job
 * @param {string} id - Job in a commit trailer
 * @returns {Promise<Job|undefined>} Nothing if the job is no longer recorded */
async function recordedJob(ctx, source, id) {
  if (id === source.id) {
    return source;
  }
  try {
    return await ctx.services.jobs.get(id);
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
      throw error;
    }
  }
}

/** @param {Job} source - Original work or follow-up
 * @returns {string} The work message even if the last round made no commit */
export function sourceMessage(source) {
  const { subjectBody, workSubject } = source.metadata;
  if (typeof subjectBody === 'string') {
    return subjectBody;
  }
  return typeof workSubject === 'string' ? workSubject : source.title;
}

/** A candidate runs no agent, so a squash names the one that did the work. Its
 * name is resolved here, as the node that builds it may list other models.
 * @param {Pick<Job,'provider'|'model'|'metadata'>} source - Reviewed job
 * @returns {{provider:string,model:string|null,identity:string}} Its agent, the
 * model it ran and what `{agent}` says of them */
export function agentOf({ provider, model, metadata }) {
  const ran = /** @type {string|null} */ (metadata.model ?? model);
  return { provider, model: ran, identity: agentIdentity(provider, ran) };
}

/** Only candidate failures can start a rebuild. A red base still pauses the lane.
 * @param {QueuePosition} work - Checked entry
 * @param {unknown} error - Failure from the required checks reader */
export function retryHostMessages({ lane, entry }, error) {
  if (!(error instanceof MessageCheckFailure)) {
    throw error;
  }
  retryMessages(lane, entry);
}
