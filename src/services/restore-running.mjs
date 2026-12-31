/**
 * A restore never turns on something that runs, reaches or approves. Where the
 * database in use has the thing, it stays as it is there. What only the backup
 * has comes back switched off.
 */
import { KV } from '#api/auth/oauth/constants.mjs';
import { storedLanding } from '#config/sections/landing.mjs';
import { scrubText } from '#core/scrub.mjs';
import { qualifiedBranchName } from '#git/branches/work-target.mjs';
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { laneKey } from '#git/queue/policy.mjs';
import { asColumn, fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { settingsFor } from './ci.mjs';
import {
  CATALOG_NAMESPACE,
  CHAT_KEY,
  DELETED_JOBS_NAMESPACE,
  FORWARDS,
  ISSUE_REQUESTS_NAMESPACE,
  JOB_SOURCE_BASES_NAMESPACE,
  JOIN_CODES,
  TOKEN_BINDINGS,
  TOKEN_PLATFORMS,
} from './constants.mjs';
import { SWITCH_NAMESPACE } from './orchestrator-switch.mjs';
import { toProject } from './project-model.mjs';
import { keepCredentials, readCredentials } from './restore-credentials.mjs';
import { keepRefusals } from './restore-queues.mjs';
import { keepState, readState } from './restore-state.mjs';

/** @import { Queryable, Row } from '#store/types.d.ts' */
/** @import { Project } from './types.d.ts' */
/** @import { RunningKept, RunningState, RunningUse } from './restore-types.d.ts' */

/** The columns of a project that run a program or push, and their "off". */
const OFF = Object.freeze({
  setup_command: null,
  review_install: 0,
  push_branches: 0,
  provider_overrides: '{}',
});
/**
 * What a project the database in use has keeps as it is: what it runs, where
 * it comes from, where its work lands, which nodes and which files it takes,
 * and the name that a job is queued by.
 */
const KEPT = [
  ...Object.keys(OFF),
  'name',
  'source_kind',
  'source',
  'remote_id',
  'default_branch',
  'labels',
  'sync',
];

/**
 * Rows of `kv` that say what was, and so come back with the backup. Any other
 * row tells a node what to do or whom to ask, or marks what was done, so it
 * stays as it is in use: one of a new namespace too.
 */
const FROM_BACKUP = [
  QUEUE_NAMESPACE,
  CATALOG_NAMESPACE,
  CHAT_KEY.namespace,
  DELETED_JOBS_NAMESPACE,
  JOB_SOURCE_BASES_NAMESPACE,
  ISSUE_REQUESTS_NAMESPACE,
  'board',
  'catalog-jobs',
  'checks.moved',
  'private-chat',
];

/**
 * Sign-ins and offers of access. A restore ends them all, so none in use is
 * carried over; with the access kept they are as the backup has them.
 */
const ACCESS = [
  KV.codes,
  KV.refresh,
  KV.requests,
  KV.used,
  FORWARDS,
  JOIN_CODES,
  TOKEN_BINDINGS,
  TOKEN_PLATFORMS,
];

const PAUSED = 'Restored from a backup: this project came back with it';

/**
 * @param {Queryable} db - A database
 * @returns {Promise<any>} Its catalog of MCP servers and skills, or null
 */
const catalogOf = async db => {
  const row = await db.get(
    "SELECT value FROM kv WHERE namespace = ? AND key = 'catalog'",
    [CATALOG_NAMESPACE]
  );

  return fromJson(row?.value, null);
};

/**
 * @param {any} catalog - A catalog
 * @returns {string[]} The approvals its entries stand on
 */
const approvalsOf = catalog =>
  [
    ...Object.values(catalog?.servers ?? {}),
    ...Object.values(catalog?.skills ?? {}),
  ].flatMap(({ approvalId }) => (approvalId ? [String(approvalId)] : []));

/**
 * What of the database in use a restore keeps running as it is.
 *
 * @param {Queryable} db - The database in use now
 * @returns {Promise<RunningState>} It
 */
export const readRunning = async db => {
  const projects = await db.all(`SELECT id, ${KEPT.join(', ')} FROM projects`);
  const other = [...FROM_BACKUP, ...ACCESS];
  const rows = await db.all(
    `SELECT namespace, key, value, updated_at FROM kv WHERE namespace NOT IN ${sqlList(other)}`,
    other
  );
  const lanes = await db.all('SELECT key, value FROM kv WHERE namespace = ?', [
    QUEUE_NAMESPACE,
  ]);
  const credentials = await readCredentials(db);
  const state = await readState(db);
  const catalog = await catalogOf(db);
  const ids = approvalsOf(catalog);
  let approvals = /** @type {Row[]} */ ([]);

  if (ids.length > 0) {
    approvals = await db.all(
      `SELECT * FROM approvals WHERE id IN ${sqlList(ids)}`,
      ids
    );
  }

  return {
    ...credentials,
    ...state,
    projects: new Map(projects.map(row => [String(row.id), row])),
    rows,
    lanes,
    catalog,
    approvals,
  };
};

/**
 * @param {Queryable} db - The restored database
 * @param {string} id - A project
 * @param {Row} values - New values by column
 * @returns {Promise<void>}
 */
const setColumns = async (db, id, values) => {
  const names = Object.keys(values).filter(name => name !== 'id');
  await db.run(
    `UPDATE projects SET ${names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`,
    [...names.map(name => asColumn(values[name])), id]
  );
};

/**
 * What a project would run, as the confirm question names it.
 *
 * @param {Project} project - A project only the backup has
 * @returns {string | null} E.g. `web: setupCommand="npm ci"`, or null when it
 * would run nothing
 */
const runs = project => {
  const overrides = project.providerOverrides;
  const parts = [
    project.setupCommand &&
      `setupCommand=${JSON.stringify(project.setupCommand)}`,
    Object.keys(overrides).length > 0 &&
      `providerOverrides=${JSON.stringify(overrides)}`,
    project.reviewInstall && 'reviewInstall',
    project.pushBranches && 'pushBranches',
  ].filter(Boolean);

  return parts.length
    ? scrubText(`${project.name}: ${parts.join(', ')}`, Infinity)
    : null;
};

/**
 * The branches a merge queue of a project could be on.
 *
 * @param {Queryable} db - The restored database
 * @param {Project} project - The project
 * @returns {Promise<string[]>} Their names
 */
const branchesOf = async (db, project) => {
  const row = await db.get(
    "SELECT value FROM settings WHERE key = 'mergeQueue'"
  );
  const overrides = /** @type {any} */ (project.providerOverrides);
  const named = [
    project.defaultBranch,
    ...(fromJson(row?.value, null)?.baseBranches ?? []),
    ...(overrides.mergeQueue?.baseBranches ?? []),
    ...(overrides.land?.baseBranches ?? []),
  ].filter(name => typeof name === 'string');

  return [
    ...new Set(
      named.flatMap(name => [
        name,
        qualifiedBranchName(name),
        name.replace(/^origin\//, ''),
      ])
    ),
  ];
};

/**
 * Gives a project paused merge queues, also where it had none yet.
 *
 * @param {Queryable} db - The restored database
 * @param {Project} project - The project
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
const pauseQueues = async (db, project, now) => {
  const branches = await branchesOf(db, project);

  for (const base of branches) {
    const key = laneKey(project, base);
    const lane = {
      project: project.id,
      name: project.name,
      base,
      key,
      paused: true,
      pauseReason: PAUSED,
      entries: [],
    };
    // One that is there is paused with every other queue.
    await db.run(
      'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (namespace, key) DO NOTHING',
      [QUEUE_NAMESPACE, key, toJson(lane), now]
    );
  }
};

/**
 * Switches the CI watch of projects off. It is on unless a project says
 * otherwise, and asks GitHub by itself, with the host's default account, about
 * the repository that the backup named.
 *
 * @param {Queryable} db - The restored database
 * @param {Project[]} projects - Those only the backup has
 * @param {boolean} accepted - Whether their overrides stay
 * @returns {Promise<void>}
 */
const stopCiWatch = async (db, projects, accepted) => {
  for (const project of projects) {
    const providerOverrides = accepted ? project.providerOverrides : {};
    const ci = settingsFor({ ...project, providerOverrides });

    if (ci) {
      await setColumns(db, project.id, {
        provider_overrides: toJson({
          ...providerOverrides,
          ci: { ...ci, observe: false },
        }),
      });
    }
  }
};

/**
 * Gives projects the columns they have now, and switches off what runs for
 * those only the backup has, unless a person accepts it.
 *
 * @param {Queryable} db - The restored database
 * @param {RunningState | null} current - What is in use
 * @param {(lines: string[]) => Promise<boolean>} accept - Asked with what the
 * new projects would run
 * @returns {Promise<{ added: Project[], left: string[] }>} The projects only
 * the backup has, and what of them stays off
 */
const keepProjects = async (db, current, accept) => {
  const rows = await db.all('SELECT * FROM projects ORDER BY name');
  const names = new Set(
    [...(current?.projects.values() ?? [])].map(mine => mine.name)
  );
  /** @type {Project[]} */
  const added = [];

  // Out of the way first: two projects may have swapped names since.
  await db.run('UPDATE projects SET name = id');

  for (const row of rows) {
    const mine = current?.projects.get(String(row.id));

    if (mine) {
      await setColumns(db, row.id, mine);
    } else {
      const name = names.has(row.name) ? `${row.name}-from-backup` : row.name;
      await db.run('UPDATE projects SET name = ? WHERE id = ?', [name, row.id]);
      added.push(toProject({ ...row, name }));
    }
  }

  const lines = added.flatMap(project => runs(project) ?? []);
  let accepted = false;

  if (lines.length > 0) {
    accepted = await accept(lines);
  }

  if (!accepted) {
    for (const { id } of added) {
      await setColumns(db, id, OFF);
    }
  }

  // Also when accepted: the question does not name it.
  await stopCiWatch(db, added, accepted);

  return { added, left: accepted ? [] : lines };
};

/**
 * Keeps the rows of `kv` that are not from the backup. For a new project the
 * orchestrator approves nothing, whatever the default says.
 *
 * @param {Queryable} db - The restored database
 * @param {RunningState | null} current - What is in use
 * @param {{ added: Project[], keepAccess: boolean, now: number }} restore - The
 * projects only the backup has, whether its access stays, and the time
 * @returns {Promise<void>}
 */
const keepRows = async (db, current, { added, keepAccess, now }) => {
  const stays = [
    ...FROM_BACKUP,
    ...(keepAccess ? [...ACCESS, KV.clients] : []),
  ];
  await db.run(
    `DELETE FROM kv WHERE namespace NOT IN ${sqlList(stays)}`,
    stays
  );
  const off = added.map(({ id }) => ({
    namespace: SWITCH_NAMESPACE,
    key: id,
    value: toJson({ on: false }),
    updated_at: now,
  }));
  // A queue that the backup does not know of stays, held and empty.
  const lanes = (current?.lanes ?? []).map(({ key, value }) => {
    const { grant: _grant, stoppedItself: _own, ...lane } = fromJson(value, {});

    return {
      namespace: QUEUE_NAMESPACE,
      key,
      value: toJson({ ...lane, paused: true, entries: [] }),
      updated_at: now,
    };
  });

  for (const row of [...(current?.rows ?? []), ...off, ...lanes]) {
    await db.run(
      'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (namespace, key) DO NOTHING',
      [row.namespace, row.key, asColumn(row.value), row.updated_at]
    );
  }
};

/**
 * Sets whether the orchestrator approves by default: as it is now, else off.
 *
 * @param {Queryable} db - The restored database
 * @param {Row | undefined} mine - The `landing` settings in use
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
const keepDefaultApproval = async (db, mine, now) => {
  const on =
    storedLanding.safeParse(fromJson(mine?.value, undefined)).data
      ?.orchestratorApproves === true;
  const row = await db.get("SELECT value FROM settings WHERE key = 'landing'");

  if (row) {
    const value = {
      ...fromJson(row.value, {}),
      orchestratorApproves: on,
    };
    await db.run("UPDATE settings SET value = ? WHERE key = 'landing'", [
      toJson(value),
    ]);
  } else if (on) {
    await db.run(
      "INSERT INTO settings (key, value, version, updated_at) VALUES ('landing', ?, 1, ?)",
      [toJson({ orchestratorApproves: on }), now]
    );
  }
};

/**
 * Puts an approval of the database in use into the restored one.
 *
 * @param {Queryable} db - The restored database
 * @param {Row} approval - The row
 * @returns {Promise<void>}
 */
const putApproval = async (db, approval) => {
  const taken = await db.get(
    'SELECT id FROM approvals WHERE ref = ? AND id <> ?',
    [approval.ref, approval.id]
  );
  const row = taken
    ? { ...approval, ref: `${approval.ref}-${approval.id}` }
    : approval;
  const names = Object.keys(row);
  await db.run(
    `INSERT INTO approvals (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
     ON CONFLICT (id) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}`,
    names.map(name => asColumn(row[name]))
  );
};

/**
 * @param {Queryable} db - The restored database
 * @param {Record<string, any>} restored - Entries of the backup's catalog
 * @param {Record<string, any>} mine - Those in use
 * @param {object} off - What an entry only the backup has is changed to
 * @returns {Promise<{ entries: Record<string, any>, added: number }>} Those in
 * use, and the others switched off
 */
const mergeEntries = async (db, restored, mine, off) => {
  const entries = { ...mine };
  let added = 0;

  for (const [name, entry] of Object.entries(restored)) {
    if (Object.hasOwn(mine, name)) {
      continue;
    }

    // Its yes of then no longer counts.
    await db.run("UPDATE approvals SET state = 'expired' WHERE id = ?", [
      entry.approvalId ?? '',
    ]);
    entries[name] = { ...entry, ...off };
    added += 1;
  }

  return { entries, added };
};

/**
 * Keeps the catalog in use. MCP servers only the backup has come back
 * unapproved, its skills switched off, and its hubs not at all.
 *
 * @param {Queryable} db - The restored database
 * @param {RunningState | null} current - What is in use
 * @param {number} now - The time
 * @returns {Promise<number>} How many MCP servers and skills wait
 */
const keepCatalog = async (db, current, now) => {
  const restored = await catalogOf(db);
  const mine = current?.catalog;

  if (!restored && !mine) {
    return 0;
  }

  const theirs = { servers: {}, skills: {}, ...restored };
  const held = { servers: {}, skills: {}, hubs: {}, ...mine };
  const servers = await mergeEntries(db, theirs.servers, held.servers, {
    approved: false,
  });
  const skills = await mergeEntries(db, theirs.skills, held.skills, {
    approved: false,
    global: false,
    projects: {},
  });

  for (const approval of current?.approvals ?? []) {
    await putApproval(db, approval);
  }

  const catalog = {
    ...(mine ?? { history: restored.history }),
    hubs: held.hubs,
    servers: servers.entries,
    skills: skills.entries,
  };
  await db.run(
    `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, 'catalog', ?, ?)
     ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [CATALOG_NAMESPACE, toJson(catalog), now]
  );

  return servers.added + skills.added;
};

/**
 * Keeps what runs, reaches or approves as it is in use, and switches off what
 * only the backup has.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {RunningUse | null} current - What is in use, or null where nothing
 * can tell
 * @param {{ accept: (lines: string[]) => Promise<boolean>, keepAccess?: boolean }} options
 * - Asked whether the setup commands and overrides of new projects come back,
 * and whether sign-ins and tokens stay as in the backup
 * @returns {Promise<RunningKept>} What stays off
 */
export const keepRunning = async (db, current, { accept, keepAccess }) => {
  const now = Date.now();
  const { added, left } = await keepProjects(db, current, accept);
  await keepRows(db, current, { added, keepAccess: Boolean(keepAccess), now });
  await keepRefusals(db, current);

  for (const project of added) {
    await pauseQueues(db, project, now);
  }

  await keepDefaultApproval(db, current?.settings.get('landing'), now);
  const catalog = await keepCatalog(db, current, now);
  const bare = await keepCredentials(db, current);
  const memories = await keepState(db, current);

  return {
    projects: added.map(project => project.name),
    left,
    catalog,
    bare,
    memories,
  };
};
