import { isAbsolute } from 'node:path';

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { redactUrl } from '#core/url.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';
import { rootProblem } from '#sources/names.mjs';

import { SOURCE_WRITE_KIND } from './constants.mjs';
import { overrides } from './merge-policy.mjs';
import {
  bindOperations,
  fromFlag,
  fromJson,
  parseInput,
  toFlag,
  toJson,
} from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Project, ProjectsService, ServiceDeps } from './types.d.ts' */

export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const projectName = z
  .string()
  .regex(PROJECT_NAME, 'lower-case letters, digits, ., - and _ (max 63)');

const gitRef = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/, 'not a valid git ref');

// Plain URLs, scp-style (git@host:org/repo.git) and file:// sources.
// Anything starting with '-' could be read as an option by git, so it is
// refused outright.
const gitSource = z
  .string()
  .min(1)
  .max(2000)
  .refine(
    value => !value.startsWith('-') && !/[\s\0]/.test(value),
    'not a valid git url'
  )
  .refine(
    value =>
      /^(https?|ssh|git|file):\/\//.test(value) ||
      /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(value),
    'git source must be an https/ssh/git/file URL or user@host:path'
  )
  .refine(value => {
    if (!value.includes('://')) {
      return true;
    }
    try {
      const url = new URL(value);
      return (
        !url.password &&
        (!url.username || url.protocol === 'ssh:') &&
        !/[?#\\]/.test(value)
      );
    } catch {
      return false;
    }
  }, 'git source must be a valid URL without credentials, query or fragment');

const NO_BRANCH =
  'a file project has no default branch: its jobs start from the snapshot of its remote';

// A file project's sync limits; unset fields take the defaults.
const syncSchema = z.strictObject({
  maxAgeMin: z.number().int().min(0).max(10_080).optional(),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 ** 3)
    .optional(),
  maxFiles: z.number().int().min(1).max(1_000_000).optional(),
  timeoutSec: z.number().int().min(10).max(86_400).optional(),
  exclude: z.array(z.string().min(1).max(256)).max(100).optional(),
});

// A folder under the remote's root; `.` is the root itself.
const remoteFolder = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    value => !value.startsWith('/') && rootProblem(value) === null,
    'a relative folder under the remote root, without .. or .git'
  );

const fields = {
  defaultBranch: gitRef.nullable().optional(),
  setupCommand: z.string().min(1).max(4000).nullable().optional(),
  pushBranches: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  providerOverrides: overrides,
};

export const createSchema = z.discriminatedUnion('sourceKind', [
  z.strictObject({
    name: projectName,
    sourceKind: z.literal('git'),
    source: gitSource,
    ...fields,
  }),
  z.strictObject({
    name: projectName,
    sourceKind: z.literal('path'),
    source: z
      .string()
      .min(1)
      .max(4000)
      .refine(isAbsolute, 'path must be absolute'),
    ...fields,
  }),
  ...FILE_REMOTE_KINDS.map(kind =>
    z.strictObject({
      name: projectName,
      sourceKind: z.literal(kind),
      remote: z.string().min(1).max(64),
      source: remoteFolder,
      sync: syncSchema.optional(),
      ...fields,
    })
  ),
]);

export const updateSchema = z.strictObject({
  source: z.string().min(1).max(4000).optional(),
  sync: syncSchema.optional(),
  ...fields,
});

/**
 * Preserve the SSH login used by git, but remove legacy embedded credentials.
 * @param {string} source - Stored git source
 */
const cleanSource = source => {
  const url = URL.parse(source);
  return url?.protocol === 'ssh:' && !url.password ? source : redactUrl(source);
};

/**
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<string[]>} Project names for doctor, never raw URLs
 */
const credentialProjects = async ({ store }) => {
  const rows = await store.all(
    "SELECT name, source FROM projects WHERE source_kind = 'git'"
  );
  return rows
    .filter(row => cleanSource(row.source) !== row.source)
    .map(row => row.name);
};

/**
 * Maps a `projects` row.
 *
 * @param {Row} row - The row
 * @returns {Project} The project
 */
const toProject = row => ({
  id: row.id,
  name: row.name,
  sourceKind: row.source_kind,
  source: row.source_kind === 'git' ? cleanSource(row.source) : row.source,
  defaultBranch: row.default_branch ?? null,
  setupCommand: row.setup_command ?? null,
  pushBranches: fromFlag(row.push_branches),
  labels: fromJson(row.labels, []),
  providerOverrides: fromJson(row.provider_overrides, {}),
  remoteId: row.remote_id ?? null,
  sync: fromJson(row.sync, {}),
  createdAt: Number(row.created_at),
});

/**
 * Whether a project's files come from a file remote.
 *
 * @param {{ sourceKind: string }} project - The project
 * @returns {boolean} True for `sftp`, `scp` and `smb`
 */
export const isFileProject = project =>
  /** @type {readonly string[]} */ (FILE_REMOTE_KINDS).includes(
    project.sourceKind
  );

/**
 * The id of the file remote a new file project names, checked to be of the
 * project's kind. A file project never pushes branches: it has no git remote,
 * and its writes go back through an approval.
 *
 * @param {ServiceDeps} deps - The store
 * @param {z.output<typeof createSchema>} data - The validated project
 * @returns {Promise<string | null>} The remote id, or null for other kinds
 */
const remoteOf = async ({ store }, data) => {
  if (!('remote' in data)) {
    return null;
  }

  const row = await store.get(
    'SELECT id, kind FROM file_remotes WHERE id = ? OR name = ?',
    [data.remote, data.remote]
  );

  if (!row) {
    throw notFound(`file remote ${data.remote} not found`);
  }

  if (row.kind !== data.sourceKind) {
    throw invalid(
      `file remote ${data.remote} is ${row.kind}, not ${data.sourceKind}`
    );
  }

  if (data.pushBranches) {
    throw invalid(
      'a file project does not push branches: its changes go back through an approval'
    );
  }

  if (data.defaultBranch) {
    throw invalid(NO_BRANCH);
  }

  return String(row.id);
};

/**
 * The columns an update writes, for the fields it sets.
 *
 * @param {z.output<typeof updateSchema>} data - The validated update
 * @returns {[string, SqlValue][]} Column and value pairs
 */
const changedColumns = data => {
  /** @type {Record<string, SqlValue | undefined>} */
  const columns = {
    source: data.source,
    default_branch: data.defaultBranch,
    setup_command: data.setupCommand,
    push_branches:
      data.pushBranches === undefined ? undefined : toFlag(data.pushBranches),
    labels: data.labels === undefined ? undefined : toJson(data.labels),
    provider_overrides:
      data.providerOverrides === undefined
        ? undefined
        : toJson(data.providerOverrides),
    sync: data.sync === undefined ? undefined : toJson(data.sync),
  };

  return /** @type {[string, SqlValue][]} */ (
    Object.entries(columns).filter(([, value]) => value !== undefined)
  );
};

/**
 * Lists every project, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Project[]>} The projects
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM projects ORDER BY name');

  return rows.map(toProject);
};

/**
 * Finds a project by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The project id or name
 * @returns {Promise<Project | null>} The project, or null
 */
const find = async ({ store }, idOrName) => {
  const row = await store.get(
    'SELECT * FROM projects WHERE id = ? OR name = ?',
    [idOrName, idOrName]
  );

  return row ? toProject(row) : null;
};

/**
 * Reads a project by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The project id or name
 * @returns {Promise<Project>} The project
 */
const get = async (deps, idOrName) => {
  const project = await find(deps, idOrName);

  if (!project) {
    throw notFound(`project ${idOrName} not found`);
  }

  return project;
};

/**
 * Registers a project: a git URL to clone, a local path, or a folder on a
 * file remote.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createSchema>} input - Name, source and defaults
 * @returns {Promise<Project>} The project
 */
const create = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(createSchema, input, 'project');
  const id = newId(ID_PREFIX.project);
  const remoteId = await remoteOf(deps, data);

  await tx.run(async () => {
    const existing = await store.get('SELECT id FROM projects WHERE name = ?', [
      data.name,
    ]);

    if (existing) {
      throw conflict(`project ${data.name} already exists`);
    }

    await store.run(
      `INSERT INTO projects (id, name, source_kind, source, default_branch, setup_command, push_branches, labels,
         provider_overrides, remote_id, sync, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        data.sourceKind,
        data.source,
        data.defaultBranch ?? null,
        data.setupCommand ?? null,
        toFlag(data.pushBranches ?? false),
        toJson(data.labels ?? []),
        toJson(data.providerOverrides ?? {}),
        remoteId,
        toJson('sync' in data ? (data.sync ?? {}) : {}),
        clock.now(),
      ]
    );
  });

  return get(deps, id);
};

/**
 * Changes a project's fields; a new source must suit its source kind.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The project id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @returns {Promise<Project>} The updated project
 */
const update = async (deps, idOrName, patch) => {
  const data = parseInput(updateSchema, patch, 'project update');
  const current = await get(deps, idOrName);

  const file = isFileProject(current);

  if (data.source !== undefined) {
    parseInput(
      createSchema,
      {
        name: current.name,
        sourceKind: current.sourceKind,
        source: data.source,
        ...(file ? { remote: current.remoteId } : {}),
      },
      'project'
    );
  }

  if (file && data.pushBranches) {
    throw invalid('a file project does not push branches');
  }

  if (file && data.defaultBranch) {
    throw invalid(NO_BRANCH);
  }

  if (!file && data.sync !== undefined) {
    throw invalid('only file projects have sync options');
  }

  const changes = changedColumns(data);

  if (changes.length > 0) {
    await deps.store.run(
      `UPDATE projects SET ${changes.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`,
      [...changes.map(([, value]) => value), current.id]
    );
  }

  return get(deps, current.id);
};

/**
 * Closes the writes back a removed project still waits on: each is denied
 * and its approval withdrawn, so nobody approves a write with nowhere to go.
 * A write already being applied finishes, failing once it finds no project.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} projectId - The removed project
 * @returns {Promise<void>}
 */
const closeWrites = async ({ store, tx, clock }, projectId) => {
  const rows = await store.all(
    `SELECT w.id, w.approval_id, a.ref FROM source_writes w
       LEFT JOIN approvals a ON a.id = w.approval_id
     WHERE w.project_id = ? AND w.state = 'pending'`,
    [projectId]
  );
  const now = clock.now();

  for (const row of rows) {
    await store.run(
      "UPDATE source_writes SET state = 'denied', error = ?, updated_at = ? WHERE id = ? AND state = 'pending'",
      ['the project was removed; nothing was written', now, row.id]
    );
    await tx.append(
      'source.updated',
      { kind: 'source-write', id: row.id },
      { writeId: row.id, projectId, state: 'denied' }
    );

    if (!row.approval_id) {
      continue;
    }

    const withdrawn = await store.run(
      "UPDATE approvals SET state = 'cancelled', decided_by = 'vespiary', decided_at = ? WHERE id = ? AND state = 'pending'",
      [now, row.approval_id]
    );

    if (withdrawn.changes > 0) {
      await tx.append(
        'approval.decided',
        { kind: 'approval', id: row.approval_id },
        {
          approvalId: row.approval_id,
          ref: row.ref,
          kind: SOURCE_WRITE_KIND,
          approved: false,
          state: 'cancelled',
          by: 'vespiary',
        }
      );
    }
  }
};

/**
 * Deletes a project. Refuses while it has queued or running jobs; finished
 * jobs keep their project id for history, and its pending writes back are
 * closed.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The project id or name
 * @returns {Promise<void>}
 */
const remove = (deps, idOrName) =>
  deps.tx.run(async () => {
    const project = await get(deps, idOrName);
    const active = await deps.store.get(
      "SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND state IN ('queued', 'leased', 'running')",
      [project.id]
    );

    if (Number(active?.n) > 0) {
      throw conflict(
        `project ${project.name} has ${active?.n} active job(s); cancel or finish them first`
      );
    }

    await deps.store.run('DELETE FROM projects WHERE id = ?', [project.id]);
    // A mapping names the project by id; left behind, it would keep its git
    // account in use.
    await deps.store.run('DELETE FROM git_mappings WHERE project_id = ?', [
      project.id,
    ]);
    await closeWrites(deps, project.id);
  });

/**
 * The repositories and directories jobs run in.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The projects service
 */
export const createProjectsService = deps =>
  bindOperations(deps, {
    credentialProjects,
    list,
    get,
    find,
    create,
    update,
    remove,
  });
