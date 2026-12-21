import { forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { createAuditService } from './audit.mjs';
import {
  grant,
  assigned,
  resolve,
  read,
  visibleRows,
  trackPersonal,
} from './memory-access.mjs';
import {
  decode,
  fields,
  rankContext,
  memoryInput,
  facets,
} from './memory-content.mjs';
import { similarities, unchangedEmbedding } from './memory-embeddings.mjs';
import { preview, markdown, fileResult } from './memory-markdown.mjs';
import { retrieve, previewRetrieval } from './memory-retrieval.mjs';
import { proposals } from './memory-suggestions.mjs';
import { cleanRecord } from './memory-validation.mjs';
import { bindOperations } from './utils.mjs';

export { memoryInput };

/** @import {ServiceDeps, SettingsService,Job,QueueDeps} from './types.d.ts' */
/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Input,Memory} from './memory-content.mjs' */
/** @typedef {Pick<Memory,"scope"|"projectId"|"status"|"author">} Target */
/** Resolve immutable scope keys on updates and check write permissions.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Target|undefined} old - Previous row
 */
const destination = (p, q, old) => {
  const kind = old?.scope ?? q.scope;
  if (!kind) {
    throw invalid('Scope required');
  }
  if (kind === 'person' ? !p.person : !p.admin && !p.proposal) {
    throw forbidden('Memory unavailable');
  }
  const project = kind === 'project' ? (old?.projectId ?? q.projectId) : null;
  if (
    kind === 'project' &&
    (!project || (p.projects && !p.projects.includes(project)))
  ) {
    throw forbidden('Project unavailable');
  }
  return { kind, project };
};

/** Agents cannot change accepted content or approve themselves.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Target|undefined} old - Previous row
 */
const checkReview = (p, { action }, old) => {
  if (
    p.proposal &&
    !(
      action === 'create' ||
      (['update', 'delete'].includes(action) &&
        old?.status === 'pending' &&
        old.author === p.actor)
    )
  ) {
    throw forbidden('Only own pending proposals');
  }
  if (['approve', 'reject'].includes(action) && old?.status !== 'pending') {
    throw invalid('Expected pending memory');
  }
};

/** Choose status independently of any client-supplied value on updates.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Memory|undefined} old - Previous row
 */
const review = (p, q, old) => {
  if (q.action === 'approve') {
    return 'active';
  }
  if (q.action === 'archive') {
    return 'archived';
  }
  if (old) {
    return old.status;
  }
  if (p.proposal || p.sourceJobId) {
    return 'pending';
  }
  return q.action === 'import' ? (q.status ?? 'active') : 'active';
};

/** Preserve pin state across agent edits.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Memory|undefined} old - Existing memory
 */
const pinValue = (p, q, old) =>
  p.proposal ? old?.pinned : (q.pinned ?? (q.action === 'pin' || old?.pinned));

/** Seal content before binding any SQL parameters.
 * @param {Deps} deps - Key and store
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {{old:Memory|undefined,id:string}} target - Record identity and previous row
 */
const save = async (deps, p, q, { old, id }) => {
  const { store, clock, secrets } = deps;
  const { kind, project } = destination(p, q, old);
  const now = clock.now();
  const data = fields.safeParse({ ...old, ...q });
  if (!data.success) {
    throw invalid('Title and body required');
  }
  const value = cleanRecord(data.data);
  const embedding = unchangedEmbedding(old, value);
  const sealed = secrets.seal(
    JSON.stringify({ ...value, embedding }),
    `memory:${id}`
  );
  const state = review(p, q, old);
  const pinned = pinValue(p, q, old);
  const values = [
    sealed.nonce,
    sealed.ciphertext,
    sealed.tag,
    state,
    Number(Boolean(pinned)),
    data.data.expiresAt ?? null,
    now,
    id,
  ];
  if (old) {
    await store.run(
      'UPDATE memories SET nonce=?,ciphertext=?,tag=?,status=?,pinned=?,expires_at=?,updated_at=? WHERE id=?',
      values
    );
    return;
  }
  const source = p.proposal ?? (q.action === 'import' ? 'import' : 'person');

  await store.run(
    'INSERT INTO memories(nonce,ciphertext,tag,status,pinned,expires_at,updated_at,id,scope,project_id,person_id,author,source,created_at,source_job_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      ...values,
      kind,
      project ?? null,
      kind === 'person' ? (p.person ?? null) : null,
      p.actor,
      source,
      now,
      p.sourceJobId ?? null,
    ]
  );
};

/** Write one item in the caller's transaction.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 */
const write = async (deps, p, q) => {
  const { action } = q;
  let row;
  let target;
  if (action !== 'create' && action !== 'import') {
    if (!q.id) {
      throw invalid('Memory id required');
    }
    [row] = await visibleRows(deps, p, { action, id: q.id });
    if (!row) {
      throw notFound('Memory unavailable');
    }
    target = {
      scope: row.scope,
      projectId: row.project_id,
      status: row.status,
      author: row.author,
    };
  }
  checkReview(p, q, target);
  const id = row ? String(row.id) : newId('mem');
  if (action === 'delete' || action === 'reject') {
    destination(p, q, target);
    await deps.store.run('DELETE FROM memories WHERE id=?', [id]);
  } else {
    await save(deps, p, q, { old: row ? decode(deps, row) : undefined, id });
  }
  await createAuditService(deps).record({
    actor: p.actor,
    via: p.via,
    action: `memory.${action}`,
    target: id,
    data: p.batch ? { batch: p.batch } : undefined,
  });
  return id;
};
/** Recheck duplicates at commit even if the caller previewed earlier.
 * @param {Deps} deps - Services
 * @param {Principal} p - Caller
 * @param {Input} q - File command
 */
const importFiles = async (deps, p, q) => {
  if (p.proposal) {
    throw forbidden('Only people can import files');
  }
  const { kind, project } = destination(p, q, undefined);
  return deps.tx.run(
    async () => {
      const rows = await read(deps, p, {
        action: 'list',
        scope: kind,
        projectId: project,
      });
      const plans = preview(q, rows);
      if (q.action === 'preview') {
        return fileResult(plans, q.perFile);
      }
      const ids = [];
      for (const section of plans.flatMap(plan => plan.sections)) {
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
    },
    { serializable: true }
  );
};

/** Validate even non-HTTP calls.
 * @param {Deps} deps - Services
 * @param {Principal} caller - Verified identity
 * @param {unknown} input - Command
 */
const execute = async (deps, caller, input) => {
  const { tx } = deps;
  const parsed = memoryInput.safeParse(input);
  if (!parsed.success) {
    throw invalid('Invalid memory command');
  }
  const q = parsed.data;
  const p = await resolve(deps, caller);
  if (q.action === 'retrieve') {
    return previewRetrieval(deps, p, q);
  }
  if (q.action === 'list' || q.action === 'export') {
    const rows = await read(deps, p, q);
    const start = q.offset ?? 0;
    const items =
      q.action === 'export' ? rows : rows.slice(start, start + (q.limit ?? 25));
    await trackPersonal(deps, p, items);
    if (q.action === 'export') {
      if (q.format === 'markdown') {
        return { markdown: markdown(rows) };
      }
      return { items: rows };
    }

    return {
      items,
      total: rows.length,
      ...facets(rows, q.facets, p.proposal),
      reviewCount: rows.filter(item => item.needsReview).length,
      admin: p.admin,
      personal: Boolean(p.person),
    };
  }
  if (q.action === 'preview' || (q.action === 'import' && q.files)) {
    return importFiles(deps, p, q);
  }
  const result = await tx.run(
    async () => {
      const ids = [];
      if (q.action === 'import') {
        if (!q.items) {
          throw invalid('Expected items');
        }
        for (const item of q.items) {
          const id = await write(deps, p, { ...item, action: 'import' });
          ids.push(id);
        }
      } else {
        const id = await write(deps, p, q);
        ids.push(id);
      }
      return { ids };
    },
    { serializable: true }
  );
  if (['create', 'update', 'approve'].includes(q.action)) {
    const items = await read(deps, p, { action: 'list', id: result.ids[0] });
    await similarities(deps, items);
  }
  return result;
};

/** Build transient reference data without changing the saved prompt.
 * @param {Deps} deps - Services
 * @param {Job} job - Leased job
 */
const context = async (deps, job) => {
  const { settings, store, clock, tx } = deps;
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
        await store.run('UPDATE memories SET last_used=? WHERE id=?', [
          clock.now(),
          id,
        ]);
      }
    });
  }
  return text;
};

/** Supply transient context only to the daemon's orchestrator in a DM.
 * @param {Deps} deps - Services
 * @param {string} person - Trusted sender
 * @param {string} text - Message
 */
const chat = async (deps, person, text) => {
  const config = await deps.settings.get('swarm');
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
  if (!config.memoryTokens) {
    return '';
  }
  const items = rows.filter(item => !item.needsReview);
  const scores = await similarities(deps, items, text);
  return rankContext(items, text, config.memoryTokens, scores).text;
};

/** Keep access, review and audit identical across transports.
 * @param {ServiceDeps} deps - Store and key
 * @param {SettingsService} settings - Memory settings
 */
export const createMemoriesService = (deps, settings) =>
  bindOperations(
    { ...deps, settings },
    { execute, context, grant, assigned, chat }
  );

/** Keep generated project notes pending.
 * @param {QueueDeps} deps - Services
 * @param {Job} job - Successful job
 * @param {string} result - Result text
 */
export const suggestMemories = async (deps, job, result) => {
  try {
    const items = await proposals(deps, job, result);
    if (!items.length) {
      return;
    }
    await deps.tx.run(async () => {
      for (const item of items) {
        await write(
          deps,
          {
            actor: 'local-model',
            via: 'job',
            admin: false,
            projects: [job.projectId],
            sourceJobId: job.id,
            proposal: 'agent',
          },
          {
            ...item,
            action: 'create',
            scope: 'project',
            projectId: job.projectId,
          }
        );
      }
    });
  } catch {
    deps.log.warn({ jobId: job.id }, 'Memory suggestions unavailable');
  }
};
