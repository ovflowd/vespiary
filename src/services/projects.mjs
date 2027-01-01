import { isAbsolute } from 'node:path';

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { repositoryOf } from '#git/remote.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';
import { rootProblem } from '#sources/names.mjs';
import { toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import { raiseOnce } from './alert-lifecycle.mjs';
import { forgetResults } from './check-history.mjs';
import { keepStopped } from './check-step-leave.mjs';
import { assertCheckSteps, dropGoneLeavesOf } from './check-steps.mjs';
import { SERIALIZABLE, SOURCE_WRITE_KIND } from './constants.mjs';
import {
  assertProjectRemoval,
  assertProjectRules,
  assertSwitchChange,
} from './landing-rules.mjs';
import {
  projectOverrideFields,
  serializeOverrides,
  singleCiOverride,
  validSettings,
  invalidSettings,
} from './merge-policy.mjs';
import { storeSwitch, switchesFor } from './orchestrator-switch.mjs';
import { changedColumns, toProject } from './project-model.mjs';
import {
  credentialProjects,
  gitRef,
  gitSource,
  NO_BRANCH,
  remoteOf,
} from './project-source.mjs';
import { pushDefault } from './push-default.mjs';
import { validateProjectTargets } from './queue/model.mjs';
import { changed as writeChanged } from './source-writes.mjs';

/** @import { ProjectDeps as ImportedProjectDeps } from './push-default.mjs' */
/** @import { ConfirmLoosening, Project, ProjectsService, ServiceDeps, SettingsService, BoundOperations } from './types.d.ts' */
/** @typedef {ImportedProjectDeps & {settings: SettingsService}} ProjectDeps */

export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

// Project overrides and routing settings validate each other across tables.
// Both writers must retry against a fresh snapshot on a serialization failure.
/** @typedef {(project: Project, changes: z.output<typeof updateSchema>) => Promise<void> | void} ProjectCheck */

const projectName = z
  .string()
  .regex(PROJECT_NAME, 'lower-case letters, digits, ., - and _ (max 63)');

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
  reviewInstall: z.boolean().optional(),
  pushBranches: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  ...projectOverrideFields,
};

export const createSchema = z
  .discriminatedUnion('sourceKind', [
    z.strictObject({
      name: projectName,
      sourceKind: z.literal('git'),
      source: gitSource,
      autoPush: z
        .union([z.literal(true), z.string().min(1).max(100)])
        .optional(),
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
  ])
  .check(singleCiOverride);

export const updateSchema = z
  .strictObject({
    expectedVersion: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    source: z.string().min(1).max(4000).optional(),
    sync: syncSchema.optional(),
    ...fields,
  })
  .check(singleCiOverride);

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
 * Lists every project, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ includeLegacyCi?: boolean }} [options] - Include the original CI override
 * @returns {Promise<Project[]>} The projects
 */
const list = async ({ store }, { includeLegacyCi } = {}) => {
  const rows = await store.all('SELECT * FROM projects ORDER BY name');

  return rows.filter(validSettings).map(row => toProject(row, includeLegacyCi));
};

/**
 * Finds a project by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The project id or name
 * @param {{ idOnly?: boolean, lock?: boolean, includeLegacyCi?: boolean }} [options] - Require an id or lock for update
 * @returns {Promise<Project | null>} The project, or null
 */
const find = async (deps, idOrName, options = {}) => {
  const { store } = deps;
  const lock = options.lock ? forUpdate(store) : '';
  const row = await store.get(
    options.idOnly
      ? `SELECT * FROM projects WHERE id = ?${lock}`
      : `SELECT * FROM projects WHERE id = ? OR name = ? ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1${lock}`,
    options.idOnly ? [idOrName] : [idOrName, idOrName, idOrName]
  );

  if (row && !validSettings(row)) {
    const text = `Invalid stored project settings for ${row.name}. Repair provider_overrides before continuing.`;
    // Listing alerts looks projects up too, so each read would add another.
    await raiseOnce(
      deps,
      { kind: 'project', id: row.id },
      { level: 'error', kind: 'security', text }
    );
    throw invalid(text);
  }
  return row ? toProject(row, options.includeLegacyCi) : null;
};

/**
 * Reads a project by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The project id or name
 * @param {{ idOnly?: boolean, lock?: boolean, includeLegacyCi?: boolean }} [options] - Require an id or lock for update
 * @returns {Promise<Project>} The project
 */
const get = async (deps, idOrName, options) => {
  const project = await find(deps, idOrName, options);

  if (!project) {
    throw notFound(`project ${idOrName} not found`);
  }

  return project;
};

/**
 * Registers a project: a git URL to clone, a local path, or a folder on a
 * file remote.
 *
 * @param {ProjectDeps} deps - Project and Git services
 * @param {z.input<typeof createSchema>} input - Name, source and defaults
 * @param {{ check?: () => Promise<void>, confirmLoosening?: ConfirmLoosening }}
 * [options] - What must hold of the other projects, checked inside the write,
 * and as of `update`
 * @returns {Promise<Project>} The project
 */
const create = async (deps, input, { check, confirmLoosening } = {}) => {
  const { store, tx, clock } = deps;
  const data = parseInput(createSchema, input, 'project');
  const id = newId(ID_PREFIX.project);
  /** @type {{ enabled: boolean, accountId: string | null }} */
  let push = { enabled: data.pushBranches ?? false, accountId: null };
  if (data.pushBranches === undefined && 'autoPush' in data && data.autoPush) {
    push = await pushDefault(deps, data.source, data.autoPush);
  }

  await tx.run(async () => {
    const remoteId = await remoteOf(deps, data);
    // SERIALIZABLE: of two writes that both pass, one runs again and sees the
    // other.
    await check?.();

    const existing = await store.get('SELECT id FROM projects WHERE name = ?', [
      data.name,
    ]);

    if (existing) {
      throw conflict(`project ${data.name} already exists`);
    }

    await validateProjectTargets(deps.settings, {}, data.providerOverrides);
    await assertCheckSteps(deps.settings, undefined, data.providerOverrides);
    await dropGoneLeavesOf(deps.settings, data);
    await assertProjectRules(deps, null, data, confirmLoosening);
    await store.run(
      `INSERT INTO projects (id, name, source_kind, source, default_branch, setup_command, review_install, push_branches, labels,
         provider_overrides, remote_id, sync, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        data.sourceKind,
        data.source,
        data.defaultBranch ?? null,
        data.setupCommand ?? null,
        toFlag(data.reviewInstall ?? false),
        toFlag(push.enabled),
        toJson(data.labels ?? []),
        serializeOverrides(data) ?? '{}',
        remoteId,
        toJson('sync' in data ? (data.sync ?? {}) : {}),
        clock.now(),
      ]
    );
    if (push.accountId) {
      await deps.git.setMapping(id, { accountId: push.accountId });
    }
    await tx.changed('project');
  }, SERIALIZABLE);

  return get(deps, id);
};

/**
 * Changes a project's fields; a new source must suit its source kind.
 *
 * @param {ProjectDeps} deps - Project services
 * @param {string} idOrName - The project id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @param {{ revision?: number, check?: ProjectCheck, confirmLoosening?: ConfirmLoosening, restartsPlans?: boolean }} [options] - The
 * revision it was made from, for a conditional update, what must hold of the
 * change, checked inside the write before anything is stored, and how to ask an
 * owner before the landing approval rule gets looser, and whether a new list of
 * check steps has stopped plans tried again
 * @returns {Promise<Project>} The updated project
 */
const update = (deps, idOrName, patch, options = {}) =>
  deps.tx.run(async () => {
    const { revision, check, confirmLoosening, restartsPlans } = options;
    const data = parseInput(updateSchema, patch, 'project update');
    const current = await get(deps, idOrName, {
      lock: true,
      includeLegacyCi: true,
    });
    if (revision !== undefined && current.revision !== revision) {
      throw conflict('Project changed elsewhere', { current });
    }
    if (data.expectedVersion && data.expectedVersion !== current.version) {
      throw conflict('Project changed. Reload the page and retry your edit.');
    }
    validateSource(current, data);
    await validateProjectTargets(
      deps.settings,
      current.providerOverrides,
      data.providerOverrides
    );
    await assertCheckSteps(
      deps.settings,
      current.providerOverrides,
      data.providerOverrides
    );
    await dropGoneLeavesOf(deps.settings, data);
    await check?.(current, data);
    await assertProjectRules(deps, current, data, confirmLoosening);

    const changes = changedColumns(data, current.providerOverrides);

    if (changes.length > 0) {
      await deps.store.run(
        `UPDATE projects SET ${changes.map(([column]) => `${column} = ?`).join(', ')}, revision = revision + 1 WHERE id = ?`,
        [...changes.map(([, value]) => value), current.id]
      );
      await deps.tx.changed('project');
    }
    if (
      data.source !== undefined &&
      repositoryOf(data.source) !== repositoryOf(current.source)
    ) {
      await forgetResults(deps, current.id);
    }

    await keepStopped(deps, current, restartsPlans);
    return get(deps, current.id, { idOnly: true });
  }, SERIALIZABLE);

/**
 * Sets whether the orchestrator may approve landings of a project.
 *
 * @param {ProjectDeps} deps - Project services
 * @param {string} idOrName - The project id or name
 * @param {{ on: boolean | null, confirmLoosening?: ConfirmLoosening }} change - Its own
 * value, null to follow the default, and how to ask an owner
 * @returns {Promise<Project>} The project
 */
const setOrchestratorApproval = (deps, idOrName, { on, confirmLoosening }) =>
  deps.tx.run(async () => {
    const project = await get(deps, idOrName, { lock: true });
    await assertSwitchChange(deps, project, on, confirmLoosening);
    await storeSwitch(deps, project.id, on);
    await deps.tx.changed('project');
    return project;
  }, SERIALIZABLE);

/**
 * Check source-specific fields against the existing project kind.
 * @param {Project} current - Stored project
 * @param {z.output<typeof updateSchema>} data - Requested changes
 */
const validateSource = (current, data) => {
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
    await writeChanged({ tx }, { id: row.id, projectId, state: 'denied' });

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
 * @param {ProjectDeps} deps - Project services
 * @param {string} id - The project id
 * @param {{ confirmLoosening?: ConfirmLoosening }} [options] - As of `update`
 * @returns {Promise<Project>} The removed project
 */
const remove = (deps, id, { confirmLoosening } = {}) =>
  deps.tx.run(async () => {
    // Row FOR UPDATE: what queues a job takes it too, so the count stays true.
    const project = await get(deps, id, { idOnly: true, lock: true });
    const active = await deps.store.get(
      "SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND state IN ('queued', 'leased', 'running')",
      [project.id]
    );

    if (Number(active?.n) > 0) {
      throw conflict(
        `project ${project.name} has ${active?.n} active job(s); cancel or finish them first`
      );
    }

    await assertProjectRemoval(deps, project, confirmLoosening);
    await storeSwitch(deps, project.id, null);
    await deps.store.run('DELETE FROM projects WHERE id = ?', [project.id]);
    // A mapping names the project by id; left behind, it would keep its git
    // account in use.
    await deps.store.run('DELETE FROM git_mappings WHERE project_id = ?', [
      project.id,
    ]);
    await deps.git.removeProjectAccounts(project.id);
    await closeWrites(deps, project.id);
    await deps.tx.changed('project');

    return project;
  });

/**
 * The repositories and directories jobs run in.
 *
 * @param {ProjectDeps} deps - Project and Git services
 * @returns {BoundOperations<{ credentialProjects: typeof credentialProjects,
 * invalidSettings: typeof invalidSettings, list: typeof list, get: typeof get,
 * find: typeof find, create: typeof create, update: typeof update, remove:
 * typeof remove, setOrchestratorApproval: typeof setOrchestratorApproval,
 * orchestratorApprovals: typeof switchesFor }>} The project operations bound
 * to these dependencies.
 */
export const createProjectsService = deps =>
  bindOperations(deps, {
    credentialProjects,
    invalidSettings,
    list,
    get,
    find,
    create,
    update,
    remove,
    setOrchestratorApproval,
    orchestratorApprovals: switchesFor,
  });
