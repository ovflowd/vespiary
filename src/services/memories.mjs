import { setImmediate } from 'node:timers/promises';

import {
  conflict,
  forbidden,
  hasErrorCode,
  invalid,
  isVespiaryError,
} from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { toBuffer } from '#store/columns.mjs';

import { SERIALIZABLE } from './constants.mjs';
import {
  selection,
  visibleRows,
  grant,
  assigned,
  awaitingReview,
  resolve,
  read,
  trackPersonal,
} from './memory-access.mjs';
import { outdated, retire } from './memory-cleanup.mjs';
import { decode, rankContext, memoryInput, facets } from './memory-content.mjs';
import { withRepeats } from './memory-duplicates.mjs';
import { similarities } from './memory-embeddings.mjs';
import { suggestionScope } from './memory-learning.mjs';
import { preview, markdown, fileResult } from './memory-markdown.mjs';
import { retrieve, previewRetrieval } from './memory-retrieval.mjs';
import { proposals } from './memory-suggestions.mjs';
import { destination, history, write } from './memory-writes.mjs';

export { memoryInput };

/** @import {ServiceDeps, SettingsService,Job,QueueDeps} from './types.d.ts' */
/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Input} from './memory-content.mjs' */
/** @import { BoundOperations } from './types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

/** Recheck duplicates at commit even if the caller previewed earlier.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Input} q - File command
 * @returns {Promise<ReturnType<typeof fileResult>>} A preview of the files,
 * or the ids of the pending notes with duplicate counts.
 */
const importFiles = async (deps, p, q) => {
  if (p.proposal) {
    throw forbidden('Only people can import files');
  }
  const { kind, project } = destination(p, q, undefined);
  const target = {
    action: /** @type {const} */ ('list'),
    scope: kind,
    projectId: project,
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    // SQLite holds its mutex across awaits. Open cold rows and parse files
    // before taking it so the leader can renew between groups.
    const rows = await selection(deps, p, target);
    const seals = new Map(rows.map(({ row, entry }) => [row.id, entry.seal]));
    const plans = await preview(
      q,
      new Set(rows.map(({ entry }) => entry.bodyKey))
    );
    const result = await deps.tx.run(async () => {
      // The same authorized IDs and seals imply the same duplicate keys,
      // even if the index has since evicted some of the prepared entries.
      const current = await visibleRows(deps, p, target, { summary: true });
      if (
        current.length !== seals.size ||
        current.some(row => !seals.get(row.id)?.equals(toBuffer(row.tag)))
      ) {
        return null;
      }
      if (q.action === 'preview') {
        return fileResult(plans, q.perFile);
      }
      const ids = [];
      for (const section of plans.flatMap(plan => plan.sections)) {
        if (ids.length && ids.length % 16 === 0) {
          await setImmediate();
        }
        const id = await write(deps, p, {
          ...section,
          action: 'import',
          status: 'pending',
          scope: kind,
          projectId: project,
        });
        ids.push(id);
      }
      return fileResult(plans, q.perFile, ids);
    }, SERIALIZABLE);
    if (result) {
      return result;
    }
  }
  throw conflict('Memories changed while checking duplicates. Try again.');
};

/** Apply one change or a structured import, then index the new text.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<{ ids: string[] }>} Ids of the written notes.
 */
const change = async (deps, p, q) => {
  const result = await deps.tx.run(async () => {
    const ids = [];
    const commands = q.reviews ?? (q.action === 'import' ? q.items : [q]);
    if (!commands) {
      throw invalid('Expected items');
    }
    for (const command of commands) {
      if (ids.length && ids.length % 16 === 0) {
        await setImmediate();
      }
      const id = await write(deps, p, { ...command, action: q.action });
      ids.push(id);
    }
    return { ids };
  }, SERIALIZABLE);
  if (['create', 'update', 'approve', 'restore', 'merge'].includes(q.action)) {
    const rows = await visibleRows(
      deps,
      p,
      { action: 'list' },
      { ids: result.ids }
    );
    const items = rows.map(row => decode(deps, row));
    await similarities(deps, items);
  }
  return result;
};

/** Page through the notes this caller reads.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<{ items: Awaited<ReturnType<typeof withRepeats>>, total:
 * number, reviewCount: number, admin: boolean, personal: boolean, facets?:
 * ReturnType<typeof facets>['facets'] }>} One page with totals for the whole selection.
 */
const list = async (deps, p, q) => {
  const rows = await selection(deps, p, q);
  const start = q.offset ?? 0;
  const page = rows.slice(start, start + (q.limit ?? 25));
  const full = await visibleRows(deps, p, q, {
    ids: page.map(({ row }) => row.id),
  });
  // An edit between selection and hydration may no longer match the search.
  const seals = new Map(page.map(({ row, entry }) => [row.id, entry.seal]));
  const items = full
    .filter(row => seals.get(row.id)?.equals(row.tag))
    .map(row => decode(deps, row));
  await trackPersonal(deps, p, items);
  // Only a person merges, and neither the totals nor a job's page offers it.
  const plain = p.proposal || q.facets || q.jobId;
  /** @type {Awaited<ReturnType<typeof withRepeats>>} */
  let shown = items;
  if (!plain) {
    shown = await withRepeats(deps, p, { items, q, rows });
  }
  return {
    items: shown,
    total: rows.length,
    ...facets(rows, q.facets, p.proposal),
    reviewCount: rows.filter(item => item.entry.needsReview).length,
    admin: p.admin,
    personal: Boolean(p.person),
  };
};

/** Return every note this caller reads.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<{ markdown: string } | { items: Awaited<ReturnType<typeof
 * read>> }>} All notes in the requested format.
 */
const exportAll = async (deps, p, q) => {
  const rows = await read(deps, p, q);
  await trackPersonal(deps, p, rows);
  return q.format === 'markdown'
    ? { markdown: markdown(rows) }
    : { items: rows };
};

/** Batch decisions deliberately have no shared edits or implicit selection.
 * @param {unknown} input - Command
 * @returns {Input} Parsed command
 */
const parseCommand = input => {
  const parsed = memoryInput.safeParse(input);
  if (!parsed.success) {
    throw invalid('Invalid memory command');
  }
  const q = parsed.data;
  if (
    q.reviews &&
    (!['approve', 'reject'].includes(q.action) ||
      Object.keys(q).some(key => key !== 'reviews' && key !== 'action'))
  ) {
    throw invalid('Send only approve or reject and a list of reviews');
  }
  return q;
};

/** Validate even non-HTTP calls.
 * @param {Deps} deps - Services
 * @param {Principal} caller - Verified identity
 * @param {unknown} input - Command
 * @returns {Promise<Awaited<ReturnType<typeof previewRetrieval | typeof
 * history | typeof list | typeof exportAll | typeof importFiles | typeof
 * change>>>} The result of whichever action the command names.
 */
const execute = async (deps, caller, input) => {
  const q = parseCommand(input);
  const p = await resolve(deps, caller);
  if (p.job && q.scope === 'project') {
    // A job reaches one project and is never told its id.
    q.projectId ??= p.projects?.[0];
  }
  if (q.action === 'retrieve') {
    return previewRetrieval(deps, p, q);
  }
  if (q.action === 'history') {
    return history(deps, p, q);
  }
  if (q.action === 'list') {
    return list(deps, p, q);
  }
  if (q.action === 'export') {
    return exportAll(deps, p, q);
  }
  if (q.action === 'preview' || (q.action === 'import' && q.files)) {
    return importFiles(deps, p, q);
  }
  return change(deps, p, q);
};

/** Record that a job or a chat received a note, which keeps it from cleanup.
 * @param {Deps} deps - Services
 * @param {string} id - Included memory
 * @returns {Promise<RunResult>} Outcome of the
 * timestamp update.
 */
const markUsed = ({ store, clock }, id) =>
  store.run('UPDATE memories SET last_used=? WHERE id=?', [clock.now(), id]);

/** Build transient reference data without changing the saved prompt.
 * @param {Deps} deps - Services
 * @param {Job} job - Leased job
 * @returns {Promise<string>} Reference text for the prompt, empty when memory
 * is off or nothing matches.
 */
const context = async (deps, job) => {
  const { settings, store, tx } = deps;
  const config = await settings.get('swarm');
  if (!config.memoryTokens) {
    return '';
  }
  const row = await store.get('SELECT requester_id FROM jobs WHERE id=?', [
    job.id,
  ]);
  const p = /** @type {Principal} */ ({
    person: row?.requester_id,
    projects: [job.projectId],
    actor: 'executor',
    via: 'job',
    admin: false,
    proposal: 'agent',
  });
  const query = [...job.labels, job.title, job.prompt].join(' ');
  const { text, matches } = await retrieve(deps, p, query, config.memoryTokens);
  if (matches.length) {
    await tx.run(async () => {
      await trackPersonal(deps, { ...p, job: job.id }, matches);
      for (const { id } of matches) {
        await store.run(
          'INSERT INTO memory_jobs(job_id,memory_id) VALUES(?,?) ON CONFLICT DO NOTHING',
          [job.id, id]
        );
        await markUsed(deps, id);
      }
    });
  }
  return text;
};

/** Supply transient context only to the daemon's orchestrator in a DM.
 * @param {Deps} deps - Services
 * @param {string} person - Trusted sender
 * @param {string} text - Message
 * @returns {Promise<string>} Matching notes as text for the message, empty when
 * none apply.
 */
const chat = async (deps, person, text) => {
  const config = await deps.settings.get('swarm');
  if (!config.memoryTokens) {
    return '';
  }
  const rows = await read(
    deps,
    {
      projects: [],
      person,
      actor: 'chat',
      via: 'chat',
      admin: false,
      proposal: 'orchestrator',
    },
    { action: 'list', status: 'active' }
  );
  const items = rows.filter(item => !item.needsReview);
  const scores = await similarities(deps, items, text);
  const found = await rankContext(items, text, config.memoryTokens, scores);
  for (const { item } of found.included) {
    await markUsed(deps, item.id);
  }
  return found.text;
};

/** Keep access, review and audit identical across transports.
 * @param {ServiceDeps} deps - Store and key
 * @param {SettingsService} settings - Memory settings
 * @returns {BoundOperations<{ execute: typeof execute, context: typeof context,
 * suggestionScope: typeof suggestionScope, grant: typeof grant, assigned:
 * typeof assigned, chat: typeof chat, awaitingReview: typeof awaitingReview,
 * outdated: typeof outdated, retire: typeof retire }>} The memory operations
 * every transport shares.
 */
export const createMemoriesService = (deps, settings) =>
  bindOperations(
    { ...deps, settings },
    {
      execute,
      context,
      suggestionScope,
      grant,
      assigned,
      chat,
      awaitingReview,
      outdated,
      retire,
    }
  );

/** A refused note, such as a repeated one, must not drop the others.
 * @param {QueueDeps} deps - Services
 * @param {Job} job - Successful job
 * @param {{title:string,body:string}} item - Generated note
 */
const suggest = async (deps, job, item) => {
  try {
    await deps.tx.run(() =>
      write(
        deps,
        {
          actor: 'local-model',
          via: 'job',
          admin: false,
          projects: [job.projectId],
          job: job.id,
          sourceJobId: job.id,
          proposal: 'agent',
        },
        {
          ...item,
          action: 'create',
          scope: 'project',
          projectId: job.projectId,
        }
      )
    );
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
  }
};

/** Keep generated project notes pending.
 * @param {QueueDeps} deps - Services
 * @param {Job} job - Successful job
 * @param {string} result - Result text
 */
export const suggestMemories = async (deps, job, result) => {
  try {
    const items = await proposals(deps, job, result);
    for (const item of items) {
      await suggest(deps, job, item);
    }
  } catch (error) {
    deps.log.warn(
      {
        jobId: job.id,
        ...(hasErrorCode(error, 'E_CONFLICT') && {
          reason: /** @type {Error} */ (error).message,
        }),
      },
      'Memory suggestions unavailable'
    );
  }
};
