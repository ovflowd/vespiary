import { isAbsolute } from 'node:path';

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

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
  );

const fields = {
  defaultBranch: gitRef.nullable().optional(),
  setupCommand: z.string().min(1).max(4000).nullable().optional(),
  pushBranches: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  providerOverrides: z.record(z.string(), z.unknown()).optional(),
};

const createSchema = z.discriminatedUnion('sourceKind', [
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
]);

const updateSchema = z.strictObject({
  source: z.string().min(1).max(4000).optional(),
  ...fields,
});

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
  source: row.source,
  defaultBranch: row.default_branch ?? null,
  setupCommand: row.setup_command ?? null,
  pushBranches: fromFlag(row.push_branches),
  labels: fromJson(row.labels, []),
  providerOverrides: fromJson(row.provider_overrides, {}),
  createdAt: Number(row.created_at),
});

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
 * Registers a project: a git URL to clone, or a local path.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createSchema>} input - Name, source and defaults
 * @returns {Promise<Project>} The project
 */
const create = async (deps, input) => {
  const { store, tx, clock } = deps;
  const data = parseInput(createSchema, input, 'project');
  const id = newId(ID_PREFIX.project);

  await tx.run(async () => {
    const existing = await store.get('SELECT id FROM projects WHERE name = ?', [
      data.name,
    ]);

    if (existing) {
      throw conflict(`project ${data.name} already exists`);
    }

    await store.run(
      `INSERT INTO projects (id, name, source_kind, source, default_branch, setup_command, push_branches, labels,
         provider_overrides, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  if (data.source !== undefined) {
    parseInput(
      createSchema,
      {
        name: current.name,
        sourceKind: current.sourceKind,
        source: data.source,
      },
      'project'
    );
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
 * Deletes a project. Refuses while it has queued or running jobs; finished
 * jobs keep their project id for history.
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
  });

/**
 * The repositories and directories jobs run in.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The projects service
 */
export const createProjectsService = deps =>
  bindOperations(deps, { list, get, find, create, update, remove });
