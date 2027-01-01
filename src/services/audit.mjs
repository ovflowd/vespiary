import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import {
  deleteInSteps,
  sqlList,
  textSearch,
  whereClause,
} from '#store/sql.mjs';
import { actionsNamed, actionsReading } from '#web/lib/audit-actions.mjs';

import { CHANGE_AREAS } from './changes.mjs';
import { publicEventData, scrubActor, scrubText } from './logs/redaction.mjs';
import { clampLimit } from './pagination.mjs';
import { asServer } from './people-basics.mjs';

/**
 * Extract a person id from a trusted principal used by approvals.
 * @param {string|null} [principal] - Authenticated principal
 * @returns {string | null} The id, or null for anyone else
 */
export const personPrincipal = principal =>
  principal?.startsWith(`${ID_PREFIX.person}_`) ? principal : null;

/**
 * Extract a token id from a trusted principal.
 * @param {string|null} [principal] - Authenticated principal
 * @returns {string | null} The token id, or null for another principal.
 */
export const tokenPrincipal = principal =>
  principal?.startsWith(`${ID_PREFIX.token}_`) ? principal : null;

/** @import { Row } from '#store/types.d.ts' */
/** @import { AuditEntry, ServiceDeps, SqlCondition } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * Maps an `audit` row.
 *
 * @param {Row} row - The row
 * @returns {AuditEntry} The entry
 */
const toEntry = row => ({
  id: row.id,
  at: Number(row.at),
  actor: scrubActor(row.actor),
  ...(row.actor_person_id && { actorPersonId: row.actor_person_id }),
  ...(row.token_id && { tokenId: row.token_id }),
  via: scrubText(row.via, Infinity),
  action: scrubText(row.action, Infinity),
  target: row.target ? scrubText(row.target, Infinity) : (row.target ?? null),
  data: publicEventData(fromJson(row.data, {})),
});

/**
 * Writes one audit entry and tells the pages that show what it is about to
 * read it again. Inside a transaction it is written at the end: the counter that
 * numbers the entries is one row, locked until the commit.
 *
 * @param {ServiceDeps} deps - The store, the clock and the transactor
 * @param {{ actor: string, actorPersonId?: string | null, tokenId?: string | null, via: string,
 * action: string, target?: string | null, data?: unknown }} entry - Who did
 * what, with which API token, through which surface, to what
 * @returns {Promise<string>} The entry's id
 */
const append = async ({ store, clock, tx }, entry) => {
  const id = newId(ID_PREFIX.audit);

  const values = [
    id,
    clock.now(),
    scrubActor(entry.actor),
    entry.actorPersonId ?? null,
    entry.tokenId ?? null,
    scrubText(entry.via, Infinity),
    scrubText(entry.action, Infinity),
    entry.target ? scrubText(entry.target, Infinity) : (entry.target ?? null),
    toJson(
      publicEventData(/** @type {Record<string,unknown>} */ (entry.data ?? {}))
    ),
  ];

  await tx.last(() =>
    asServer(() =>
      store.run(
        'INSERT INTO audit (id, at, actor, actor_person_id, token_id, via, action, target, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        values
      )
    )
  );

  const [subject = ''] = entry.action.split('.');
  // A secret may be the credential of an account.
  const area = subject === 'secret' ? 'account' : subject;

  if (CHANGE_AREAS.includes(area)) {
    await tx.changed(area);
  }

  return id;
};

/**
 * Records an administrative action. `data` passes through the redactor:
 * anything under a key that looks like a credential is masked. What it records
 * has often happened already, so no check of a request's caller may keep it
 * out.
 *
 * @param {ServiceDeps} deps - The store, the clock and the transactor
 * @param {Parameters<typeof append>[1]} entry - As `append` takes it
 * @returns {Promise<string>} The entry's id
 */
export const record = (deps, entry) => asServer(() => append(deps, entry));

/**
 * @typedef {{ area?: 'integrations', action?: string, actor?: string, search?: string,
 * since?: string, until?: string }} AuditFilters
 */

/**
 * Integration history is kept in its own table.
 *
 * @param {AuditFilters} query - History selection
 * @returns {'audit' | 'installation_history'} The table name
 */
const auditTable = query =>
  query.area === 'integrations' ? 'installation_history' : 'audit';

/**
 * A condition on the action, for a list of codes.
 *
 * @param {string[]} codes - Audited actions
 * @returns {[string, ...string[]]} The condition, false for an empty list
 */
const actionIn = codes =>
  codes.length ? [`action IN ${sqlList(codes)}`, ...codes] : ['1 = 0'];

/**
 * Entries whose actor, action, target or token id holds a text. An action
 * counts by its code and by the words the dashboard has for it.
 *
 * @param {string | undefined} text - The search text
 * @param {string} table - `audit`, or the installation history, which has no
 * token ids
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
const auditSearch = (text, table) => {
  const search = textSearch(
    [
      'actor',
      'action',
      'target',
      ACTION_WORDS,
      // By its id: two tokens can have the same label.
      ...(table === 'audit' ? ['token_id'] : []),
    ],
    text
  );
  if (!search) {
    return null;
  }
  const [sql, ...params] = search;
  const [byWords, ...codes] = actionIn(actionsReading(text ?? ''));

  return [`(${sql} OR ${byWords})`, ...params, ...codes];
};

/** An action's code with spaces: `job.run-again` is "job run again". */
const ACTION_WORDS =
  "REPLACE(REPLACE(REPLACE(action, '.', ' '), '-', ' '), '_', ' ')";

/**
 * Entries of one action, named by its code or in words.
 *
 * @param {string} name - e.g. `person.create` or `Added a person`
 * @returns {SqlCondition} The condition
 */
const actionNamed = name => {
  const [byWords, ...codes] = actionIn(actionsNamed(name));

  return [
    `(action = ? OR LOWER(${ACTION_WORDS}) = LOWER(?) OR ${byWords})`,
    name,
    name,
    ...codes,
  ];
};

/**
 * Use the same filters and publication order for snapshots and live reads.
 * @param {ServiceDeps} deps - Audit store
 * @param {AuditFilters & { before?: string }} query - History filters
 * @param {number} limit - Maximum rows to read
 * @param {{ after: number, through: number }} [range] - Live publication range
 * @returns {Promise<Row[]>} Matching rows
 */
const readRows = async ({ store }, query, limit, range) => {
  const table = auditTable(query);
  const { where, params } = whereClause([
    auditSearch(query.search, table),
    query.since && ['at >= ?', Date.parse(query.since)],
    query.until && ['at <= ?', Date.parse(`${query.until}T23:59:59.999Z`)],
    range && [
      'publication > ? AND publication <= ?',
      range.after,
      range.through,
    ],
    query.before && [
      `publication < (SELECT publication FROM ${table} WHERE id = ?)`,
      query.before,
    ],
    query.action && actionNamed(query.action),
    query.actor && ['actor = ?', query.actor],
  ]);
  return store.all(
    `SELECT * FROM ${table} ${where} ORDER BY publication ${range ? 'ASC' : 'DESC'} LIMIT ?`,
    [...params, limit]
  );
};

/**
 * Reads the most recently published entries first.
 * @param {ServiceDeps} deps - The store
 * @param {AuditFilters & { limit?: number, before?: string }} [query] - Filters and a page cursor
 * @returns {Promise<{entries: AuditEntry[], next: string | null}>} The entries
 */
const page = async (deps, query = {}) => {
  const limit = clampLimit(query.limit);
  const rows = await readRows(deps, query, limit + 1);
  const entries = rows.slice(0, limit).map(toEntry);
  return {
    entries,
    next: rows.length > limit ? (entries.at(-1)?.id ?? null) : null,
  };
};

/**
 * Reads just the entries for callers that do not need a cursor.
 * @param {ServiceDeps} deps - The store
 * @param {Parameters<typeof page>[1]} [query] - Filters
 * @returns {Promise<AuditEntry[]>} Matching entries
 */
const list = async (deps, query) => {
  const result = await page(deps, query);
  return result.entries;
};

/**
 * Finds an install whose request and completion bracket a legacy approval.
 * @param {ServiceDeps} deps - Audit storage
 * @param {string} target - Server name
 * @param {string} approvalId - Approval for the current declaration
 * @returns {Promise<AuditEntry | undefined>} The completing entry, if both
 * exist
 */
const catalogInstall = async ({ store }, target, approvalId) => {
  const cursor = `${ID_PREFIX.audit}_${approvalId.slice(ID_PREFIX.approval.length + 1)}`;
  const completed = await store.get(
    `SELECT * FROM installation_history
     WHERE target = ? AND id > ? AND action IN ('mcp-server.install', 'mcp-server.save', 'mcp-server.remove')
     ORDER BY id LIMIT 1`,
    [target, cursor]
  );
  if (completed?.action !== 'mcp-server.install') {
    return;
  }
  const requested = await store.get(
    `SELECT * FROM audit
     WHERE target = ? AND id < ? AND action = 'agent-catalog.request'
     ORDER BY id DESC LIMIT 1`,
    [target, completed.id]
  );
  if (
    requested &&
    requested.id < cursor &&
    requested.actor === completed.actor &&
    requested.via === completed.via &&
    toEntry(requested).data.action === 'install'
  ) {
    return toEntry(completed);
  }
};

/**
 * Resolve the last delivered ID once on connection. When retention removed
 * the cursor, replay retained matches so a late commit cannot be skipped.
 * @param {ServiceDeps} deps - Audit store
 * @param {string} [id] - Last delivered ID, omitted to start at the beginning
 * @param {AuditFilters} [query] - History selection
 * @returns {Promise<number>} Publication position
 */
const resumePosition = async ({ store }, id, query = {}) => {
  const start = query.area === 'integrations' ? Number.MIN_SAFE_INTEGER : 0;
  if (!id) {
    return start;
  }
  const row = await store.get(
    `SELECT publication FROM ${auditTable(query)} WHERE id = ?`,
    [id]
  );
  return row?.publication ?? start;
};

/**
 * Bound each poll to publications already committed across all writers.
 * @param {ServiceDeps} deps - Audit store
 * @returns {Promise<number>} Last committed position, even after pruning
 */
const latestPosition = async ({ store }) => {
  const row = await store.get('SELECT published FROM audit_counter');
  return row?.published ?? 0;
};

/**
 * Keep publication positions internal, including when a stream stalls mid-page.
 * @param {ServiceDeps} deps - Audit store
 * @param {AuditFilters} query - Matching rows
 * @param {{ after: number, through: number }} range - Last position and poll watermark
 * @param {number} limit - Batch size
 * @returns {Promise<{ entry: AuditEntry, position: number }[]>} Live batch
 */
const published = async (deps, query, range, limit) => {
  const rows = await readRows(deps, query, limit, range);
  return rows.map(row => ({ entry: toEntry(row), position: row.publication }));
};

/**
 * Deletes entries recorded before a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} olderThan - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many entries were deleted
 */
const prune = async ({ store }, olderThan) =>
  deleteInSteps(store, 'audit', ['at < ?', olderThan]);

/**
 * The audit log of administrative actions.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {BoundOperations<{ record: typeof record, list: typeof list, page:
 * typeof page, catalogInstall: typeof catalogInstall, resumePosition: typeof
 * resumePosition, latestPosition: typeof latestPosition, published: typeof
 * published, prune: typeof prune }>} The bound audit operations
 */
export const createAuditService = deps =>
  bindOperations(deps, {
    record,
    list,
    page,
    catalogInstall,
    resumePosition,
    latestPosition,
    published,
    prune,
  });
