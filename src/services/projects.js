import { isAbsolute } from "node:path";

import { z } from "zod";

import { conflict, notFound } from "../core/errors.js";
import { ID_PREFIX, newId } from "../core/ids.js";
import { fromFlag, fromJson, parseInput, toFlag, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} Project
 * @property {string} id
 * @property {string} name
 * @property {'git' | 'path'} sourceKind
 * @property {string} source
 * @property {string | null} defaultBranch
 * @property {string | null} setupCommand
 * @property {boolean} pushBranches
 * @property {string[]} labels
 * @property {Record<string, unknown>} providerOverrides
 * @property {number} createdAt
 */

export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const gitRef = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/, "not a valid git ref");

// Plain URLs, scp-style (git@host:org/repo.git) and file:// sources. Anything starting with '-' could be read as an
// option by git, so it is refused outright.
const gitSource = z
  .string()
  .min(1)
  .max(2000)
  .refine((value) => !value.startsWith("-") && !/[\s\0]/.test(value), "not a valid git url")
  .refine(
    (value) => /^(https?|ssh|git|file):\/\//.test(value) || /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(value),
    "git source must be an https/ssh/git/file URL or user@host:path",
  );

const fields = {
  defaultBranch: gitRef.nullable().optional(),
  setupCommand: z.string().min(1).max(4000).nullable().optional(),
  pushBranches: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  providerOverrides: z.record(z.string(), z.unknown()).optional(),
};

const createSchema = z.discriminatedUnion("sourceKind", [
  z.strictObject({
    name: z.string().regex(PROJECT_NAME, "lower-case letters, digits, ., - and _ (max 63)"),
    sourceKind: z.literal("git"),
    source: gitSource,
    ...fields,
  }),
  z.strictObject({
    name: z.string().regex(PROJECT_NAME, "lower-case letters, digits, ., - and _ (max 63)"),
    sourceKind: z.literal("path"),
    source: z.string().min(1).max(4000).refine(isAbsolute, "path must be absolute"),
    ...fields,
  }),
]);

const updateSchema = z.strictObject({ source: z.string().min(1).max(4000).optional(), ...fields });

/**
 * @param {any} row
 * @returns {Project}
 */
function toProject(row) {
  return {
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
  };
}

/** @param {ServiceDeps} deps */
export function createProjectsService({ store, tx, clock }) {
  const service = {
    /** @returns {Promise<Project[]>} */
    async list() {
      const rows = await store.all("SELECT * FROM projects ORDER BY name");
      return rows.map(toProject);
    },

    /**
     * @param {string} idOrName
     * @returns {Promise<Project>}
     */
    async get(idOrName) {
      const row = await store.get("SELECT * FROM projects WHERE id = ? OR name = ?", [idOrName, idOrName]);
      if (!row) throw notFound(`project ${idOrName} not found`);
      return toProject(row);
    },

    /**
     * @param {string} idOrName
     * @returns {Promise<Project | null>}
     */
    async find(idOrName) {
      const row = await store.get("SELECT * FROM projects WHERE id = ? OR name = ?", [idOrName, idOrName]);
      return row ? toProject(row) : null;
    },

    /**
     * @param {z.input<typeof createSchema>} input
     * @returns {Promise<Project>}
     */
    async create(input) {
      const data = parseInput(createSchema, input, "project");
      const id = newId(ID_PREFIX.project);
      await tx.run(async () => {
        const existing = await store.get("SELECT id FROM projects WHERE name = ?", [data.name]);
        if (existing) throw conflict(`project ${data.name} already exists`);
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
          ],
        );
      });
      return service.get(id);
    },

    /**
     * @param {string} idOrName
     * @param {z.input<typeof updateSchema>} patch
     * @returns {Promise<Project>}
     */
    async update(idOrName, patch) {
      const data = parseInput(updateSchema, patch, "project update");
      const current = await service.get(idOrName);
      if (data.source !== undefined) {
        parseInput(
          createSchema,
          { name: current.name, sourceKind: current.sourceKind, source: data.source },
          "project",
        );
      }
      /** @type {[string, string | number | null][]} */
      const changes = [];
      if (data.source !== undefined) changes.push(["source", data.source]);
      if (data.defaultBranch !== undefined) changes.push(["default_branch", data.defaultBranch]);
      if (data.setupCommand !== undefined) changes.push(["setup_command", data.setupCommand]);
      if (data.pushBranches !== undefined) changes.push(["push_branches", toFlag(data.pushBranches)]);
      if (data.labels !== undefined) changes.push(["labels", toJson(data.labels)]);
      if (data.providerOverrides !== undefined) changes.push(["provider_overrides", toJson(data.providerOverrides)]);
      if (changes.length > 0) {
        await store.run(`UPDATE projects SET ${changes.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`, [
          ...changes.map(([, value]) => value),
          current.id,
        ]);
      }
      return service.get(current.id);
    },

    /**
     * Refuses while the project has queued or running jobs; finished jobs keep their project id for history.
     * @param {string} idOrName
     */
    async remove(idOrName) {
      await tx.run(async () => {
        const project = await service.get(idOrName);
        const active = await store.get(
          "SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND state IN ('queued', 'leased', 'running')",
          [project.id],
        );
        if (Number(active?.n) > 0) {
          throw conflict(`project ${project.name} has ${active?.n} active job(s); cancel or finish them first`);
        }
        await store.run("DELETE FROM projects WHERE id = ?", [project.id]);
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createProjectsService>} ProjectsService */
