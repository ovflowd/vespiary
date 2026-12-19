import { forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { createAuditService } from './audit.mjs';
import {
  fields,
  clean,
  decode,
  rankContext,
  memoryInput,
} from './memory-content.mjs';
import { bindOperations } from './utils.mjs';

export { memoryInput };

/** @import {ServiceDeps, SettingsService,Job} from './types.d.ts' */
/** @typedef {{actor:string,via:string,admin:boolean,projects:string[]|null,person?:string|null,job?:string,tokenId?:string,proposal?:'agent'|'orchestrator'}} Principal */
/** @import {Input,Memory} from './memory-content.mjs' */
/** @typedef {ServiceDeps & {settings:SettingsService}} Deps */

/** Only the daemon can mark a token as assigned to a running worker.
 * @param {ServiceDeps} deps - Store
 * @param {string} tokenId - Token minted at launch
 */
const grant = async ({ store }, tokenId) => {
  await store.run('UPDATE api_tokens SET memory_access=1 WHERE id=?', [
    tokenId,
  ]);
};

/** A user-created token may have the same scope string as a worker.
 * @param {ServiceDeps} deps - Store
 * @param {string|undefined} tokenId - Verified id
 */
const assigned = async ({ store }, tokenId) => {
  if (!tokenId) {
    return false;
  }
  const found = await store.get(
    'SELECT id FROM api_tokens WHERE id=? AND memory_access=1 AND revoked=0',
    [tokenId]
  );
  return Boolean(found);
};

/** Resolve a worker from its issued job token.
 * @param {Deps} deps - Services
 * @param {Principal} caller - Verified identity
 */
const resolve = async (deps, caller) => {
  const { store } = deps;
  if (!caller.job) {
    return caller;
  }
  const job = await store.get(
    'SELECT project_id,requester_id FROM jobs WHERE id=?',
    [caller.job]
  );
  if (!job) {
    throw forbidden('Missing job');
  }
  const trusted = await assigned(deps, caller.tokenId);
  return {
    ...caller,
    projects: [job.project_id],
    person: trusted ? job.requester_id : null,
  };
};

/** Apply ownership before search, counts or export.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Filters
 */
const read = async (deps, p, q) => {
  const { store, clock } = deps;
  let projects = '1=1';
  if (p.projects) {
    projects = p.projects.length
      ? `project_id IN (${p.projects.map(() => '?').join(',')})`
      : '1=0';
  }
  const clauses = [
    `(scope='shared' OR (scope='person' AND person_id=?) OR (scope='project' AND ${projects}))`,
  ];
  const params = [p.person ?? null, ...(p.projects ?? [])];
  for (const [column, value] of [
    ['id', q.id],
    ['scope', q.scope],
    ['project_id', q.projectId],
    ['status', q.status],
  ]) {
    if (value) {
      clauses.push(`${column}=?`);
      params.push(value);
    }
  }
  if (q.jobId) {
    if (p.job && q.jobId !== p.job) {
      throw forbidden('Outside job scope');
    }
    if (p.projects) {
      const job = await store.get('SELECT project_id FROM jobs WHERE id=?', [
        q.jobId,
      ]);
      if (!job || !p.projects.includes(job.project_id)) {
        throw notFound('Job unavailable');
      }
    }
    clauses.push('id IN (SELECT memory_id FROM memory_jobs WHERE job_id=?)');
    params.push(q.jobId);
  }
  if (p.proposal) {
    clauses.push(
      "((status='active' AND (expires_at IS NULL OR expires_at>?)) OR (status='pending' AND author=?))"
    );
    params.push(String(clock.now()), p.actor);
  }
  const rows = await store.all(
    `SELECT m.*, (SELECT name FROM projects WHERE id=m.project_id) AS project_name, (SELECT count(*) FROM memory_jobs WHERE memory_id=m.id) AS uses FROM memories m WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC,id DESC`,
    params
  );
  return rows
    .map(row => decode(deps, row))
    .filter(
      m =>
        (!q.search ||
          `${m.title} ${m.body}`
            .toLowerCase()
            .includes(q.search.toLowerCase())) &&
        q.tags?.every(tag => m.tags.includes(tag)) !== false
    );
};

/** Resolve immutable scope keys on updates and check write permissions.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Memory|undefined} old - Previous row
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
 * @param {Memory|undefined} old - Previous row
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
 * @param {Deps} deps - Configuration
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {{old:Memory|undefined,kind:Memory['scope']}} target - Record identity and previous row
 */
const review = async ({ settings }, p, q, { old, kind }) => {
  if (q.action === 'approve') {
    return 'active';
  }
  if (q.action === 'archive') {
    return 'archived';
  }
  if (old) {
    return old.status;
  }
  if (q.action === 'import') {
    return q.status ?? 'active';
  }
  if (!p.proposal) {
    return 'active';
  }
  const config = await settings.get('swarm');
  const accept = {
    shared: config.memoryAutoShared,
    project: config.memoryAutoProject,
    person: config.memoryAutoPerson,
  };
  return accept[kind] ? 'active' : 'pending';
};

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
  const value = {
    title: clean(data.data.title),
    body: clean(data.data.body),
    tags: (data.data.tags ?? []).map(clean),
  };
  const sealed = secrets.seal(JSON.stringify(value), `memory:${id}`);
  const state = await review(deps, p, q, { old, kind });
  const pinned = p.proposal
    ? old?.pinned
    : (q.pinned ?? (q.action === 'pin' || old?.pinned));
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
    'INSERT INTO memories(nonce,ciphertext,tag,status,pinned,expires_at,updated_at,id,scope,project_id,person_id,author,source,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      ...values,
      kind,
      project ?? null,
      kind === 'person' ? (p.person ?? null) : null,
      p.actor,
      source,
      now,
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
  let old;
  if (action !== 'create' && action !== 'import') {
    if (!q.id) {
      throw invalid('Memory id required');
    }
    [old] = await read(deps, p, { action: 'list', id: q.id });
    if (!old) {
      throw notFound('Memory unavailable');
    }
  }
  checkReview(p, q, old);
  const id = old?.id ?? newId('mem');
  if (action === 'delete' || action === 'reject') {
    destination(p, q, old);
    await deps.store.run('DELETE FROM memories WHERE id=?', [id]);
  } else {
    await save(deps, p, q, { old, id });
  }
  await createAuditService(deps).record({
    actor: p.actor,
    via: p.via,
    action: `memory.${action}`,
    target: id,
  });
  return id;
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
  if (q.action === 'list' || q.action === 'export') {
    const rows = await read(deps, p, q);
    if (q.action === 'export') {
      return { items: rows };
    }
    const start = q.offset ?? 0;
    const items = rows.slice(start, start + (q.limit ?? 25));
    return {
      items,
      total: rows.length,
      admin: p.admin,
      personal: Boolean(p.person),
    };
  }
  return tx.run(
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
  const items = await read(deps, p, { action: 'list', status: 'active' });
  const { text, ids } = rankContext(
    items,
    [...job.labels, job.title, job.prompt].join(' '),
    config.memoryTokens
  );
  if (ids.length) {
    await tx.run(async () => {
      for (const id of ids) {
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
  const items = await read(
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
  return rankContext(items, text, config.memoryTokens).text;
};

/** Keep access, review and audit identical across transports.
 * @param {ServiceDeps} deps - Store and key
 * @param {SettingsService} settings - Review defaults
 */
export const createMemoriesService = (deps, settings) =>
  bindOperations(
    { ...deps, settings },
    { execute, context, grant, assigned, chat }
  );
