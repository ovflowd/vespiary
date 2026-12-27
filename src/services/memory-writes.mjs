import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { createAuditService } from './audit.mjs';
import { visibleRows } from './memory-access.mjs';
import { decode, fields } from './memory-content.mjs';
import { combine, mergeable } from './memory-duplicates.mjs';
import { unchangedEmbedding } from './memory-embeddings.mjs';
import { remember } from './memory-index.mjs';
import { checkSuggestion } from './memory-learning.mjs';
import { cleanRecord } from './memory-validation.mjs';
import {
  keepVersion,
  listVersions,
  restoredFields,
} from './memory-versions.mjs';

/** @import {Principal,Deps} from './memory-access.mjs' */
/** @import {Input,Memory} from './memory-content.mjs' */
/** @import { Row } from '#store/types.d.ts' */
/** @typedef {Pick<Memory,"scope"|"projectId"|"status"|"author">} Target */

/**
 * Resolve immutable scope keys on updates and check write permissions.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Target|undefined} old - Previous row
 * @returns {{ kind: Memory['scope'], project: Memory['projectId'] | undefined
 * }} The scope and its project
 */
export const destination = (p, q, old) => {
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

/** Accept only the text a person saw. The job that suggested it may edit it
 * until then, while the page still shows the earlier text.
 * @param {Input} q - Command
 * @param {Memory} old - Current text
 */
const checkRevision = ({ action, revision }, old) => {
  if (action === 'approve' && !revision) {
    throw invalid('Send the revision you reviewed, as list shows it');
  }
  if (revision && revision !== old.revision) {
    throw conflict('This memory changed. Review it again.');
  }
};

/**
 * Choose status independently of any client-supplied value on updates.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Memory|undefined} old - Previous row
 * @returns {Memory['status']} The status to store
 */
const review = (p, q, old) => {
  if (
    q.action === 'approve' ||
    (q.action === 'restore' && q.version === undefined)
  ) {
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

/**
 * Preserve pin state across agent edits.
 * @param {Principal} p - Caller
 * @param {Input} q - Command
 * @param {Memory|undefined} old - Existing memory
 * @returns {boolean | undefined} The pin to store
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
  let reviewerId = old?.reviewerId ?? null;
  if (p.job) {
    const place = { kind, project, isNew: !old };
    reviewerId = await checkSuggestion(
      deps,
      { ...p, job: p.job },
      value,
      place
    );
  }

  const sealed = secrets.seal(
    JSON.stringify({ ...value, embedding: unchangedEmbedding(old, value) }),
    `memory:${id}`
  );
  remember(deps, { id, tag: sealed.tag }, value, false);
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
    state === 'active' ? null : reviewerId,
    id,
  ];
  if (old) {
    await keepVersion(deps, p.actor, old, value);
    await store.run(
      'UPDATE memories SET nonce=?,ciphertext=?,tag=?,status=?,pinned=?,expires_at=?,updated_at=?,reviewer_id=? WHERE id=?',
      values
    );
    return;
  }
  const source = p.proposal ?? (q.action === 'import' ? 'import' : 'person');

  await store.run(
    'INSERT INTO memories(nonce,ciphertext,tag,status,pinned,expires_at,updated_at,reviewer_id,id,scope,project_id,person_id,author,source,created_at,source_job_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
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

/**
 * Find the note a command names.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<{ row: Row, target: Target }>} The row and what permissions
 * are checked against
 */
const find = async (deps, p, { action, id }) => {
  if (!id) {
    throw invalid('Memory id required');
  }
  const [row] = await visibleRows(deps, p, { action, id });
  if (!row) {
    throw notFound('Memory unavailable');
  }
  const target = {
    scope: row.scope,
    projectId: row.project_id,
    status: row.status,
    author: row.author,
  };
  return { row, target };
};

/**
 * Show earlier texts to whoever may edit the note. A reader could otherwise
 * see what an edit took out.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<{ versions: Awaited<ReturnType<typeof listVersions>> }>}
 * The earlier texts
 */
export const history = async (deps, p, q) => {
  if (p.proposal) {
    throw forbidden('Only people can read earlier versions');
  }
  const { row, target } = await find(deps, p, q);
  destination(p, q, target);
  const versions = await listVersions(deps, row.id);
  return { versions };
};

/**
 * Fold a note into the one it repeats, and archive it. The card showed its text
 * and named the other, so neither may have changed since.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<string>} The id of the archived note
 */
const merge = async (deps, p, q) => {
  if (p.proposal) {
    throw forbidden('Only people can merge memories');
  }
  const { action, into, revision } = q;
  if (!into || !revision) {
    throw invalid('Send into and the revision of both notes, as list shows it');
  }
  const from = await find(deps, p, q);
  const target = await find(deps, p, { action, id: into.id });
  if (!mergeable(target.row, from.row)) {
    throw invalid('Expected two current memories in the same place');
  }
  destination(p, q, from.target);
  const source = decode(deps, from.row);
  const old = decode(deps, target.row);
  checkRevision({ action, revision }, source);
  checkRevision({ action, revision: into.revision }, old);
  await save(
    deps,
    p,
    {
      action: 'update',
      ...combine(old, source),
      pinned: old.pinned || source.pinned,
      // Nothing in the merged note may end before it would have on its own.
      expiresAt:
        old.expiresAt &&
        source.expiresAt &&
        Math.max(old.expiresAt, source.expiresAt),
    },
    { old, id: old.id }
  );
  await deps.store.run(
    "UPDATE memories SET status='archived',pinned=0,updated_at=? WHERE id=?",
    [deps.clock.now(), source.id]
  );
  return old.id;
};

/** Delete, merge or save one item.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<string>} The memory it is about
 */
const apply = async (deps, p, q) => {
  const { action } = q;
  if (action === 'merge') {
    return merge(deps, p, q);
  }
  /** @type {Partial<Awaited<ReturnType<typeof find>>>} */
  let found = {};
  if (action !== 'create' && action !== 'import') {
    found = await find(deps, p, q);
  }
  const { row, target } = found;
  checkReview(p, q, target);
  const id = row ? String(row.id) : newId('mem');
  if (action === 'delete' || action === 'reject') {
    destination(p, q, target);
    if (action === 'reject' && row && q.revision) {
      checkRevision(q, decode(deps, row));
    }
    await deps.store.run('DELETE FROM memories WHERE id=?', [id]);
  } else {
    const old = row ? decode(deps, row) : undefined;
    if (old) {
      checkRevision(q, old);
    }
    let edit = q;
    if (old && action === 'restore') {
      const restored = await restoredFields(deps, q, old);
      edit = { ...q, ...restored };
    }
    await save(deps, p, edit, { old, id });
  }
  return id;
};

/**
 * Write one item in the caller's transaction.
 * @param {Deps} deps - Services
 * @param {Principal} p - Resolved caller
 * @param {Input} q - Command
 * @returns {Promise<string>} The id of the written note
 */
export const write = async (deps, p, q) => {
  const id = await apply(deps, p, q);
  await createAuditService(deps).record({
    actor: p.actor,
    actorPersonId: p.actorPersonId,
    tokenId: p.tokenId,
    via: p.via,
    action: `memory.${q.action}`,
    target: id,
    data: p.batch ? { batch: p.batch } : undefined,
  });
  return id;
};
