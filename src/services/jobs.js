import { notFound } from "../core/errors.js";
import { readTailOrGzipped } from "../core/fs.js";
import { readTextFile } from "../executor/files.js";
import { FINISHED_STATES, JOB_STATES, toJob } from "./job-model.js";
import { clampLimit, forUpdate, fromJson, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { Job, JobState } from './job-model.js' */
/** @import { ProjectsService } from './projects.js' */

/**
 * Read side of jobs plus the non-state annotations (progress lines, acks, metadata).
 * @param {ServiceDeps & { paths: import('../core/paths.js').Paths }} deps
 * @param {{ projects: ProjectsService }} services
 */
export function createJobsService({ store, tx, clock, paths }, { projects }) {
  /**
   * @param {string} id
   * @returns {Promise<Job>}
   */
  const get = async (id) => {
    const row = await store.get("SELECT * FROM jobs WHERE id = ?", [id]);
    if (!row) throw notFound(`job ${id} not found`);
    return toJob(row);
  };

  const service = {
    get,

    /**
     * Newest first.
     * @param {{ state?: JobState | JobState[], project?: string, parentId?: string, createdBy?: string,
     *   before?: string, limit?: number }} [query]
     * @returns {Promise<Job[]>}
     */
    async list(query = {}) {
      /** @type {string[]} */
      const where = [];
      /** @type {(string | number)[]} */
      const params = [];
      if (query.state !== undefined) {
        const states = [query.state].flat().filter((state) => JOB_STATES.includes(state));
        if (states.length === 0) return [];
        where.push(`state IN (${states.map(() => "?").join(", ")})`);
        params.push(...states);
      }
      if (query.project) {
        const project = await projects.get(query.project);
        where.push("project_id = ?");
        params.push(project.id);
      }
      if (query.parentId) {
        where.push("parent_id = ?");
        params.push(query.parentId);
      }
      if (query.createdBy) {
        where.push("created_by = ?");
        params.push(query.createdBy);
      }
      if (query.before) {
        where.push("id < ?");
        params.push(query.before);
      }
      params.push(clampLimit(query.limit, 100, 1000));
      const rows = await store.all(
        `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
        params,
      );
      return rows.map(toJob);
    },

    /** @returns {Promise<Record<JobState, number>>} */
    async counts() {
      const rows = await store.all("SELECT state, COUNT(*) AS n FROM jobs GROUP BY state");
      const out = /** @type {Record<JobState, number>} */ (Object.fromEntries(JOB_STATES.map((state) => [state, 0])));
      for (const row of rows) out[/** @type {JobState} */ (row.state)] = Number(row.n);
      return out;
    },

    /** @param {string} id */
    files(id) {
      return paths.job(id);
    },

    /**
     * @param {string} id
     * @param {{ tail?: number }} [options]
     */
    async readOutput(id, options = {}) {
      await get(id);
      return readTailOrGzipped(paths.job(id).output, options.tail ?? 200);
    },

    /**
     * @param {string} id
     * @param {{ tail?: number }} [options]
     */
    async readLog(id, options = {}) {
      await get(id);
      return readTailOrGzipped(paths.job(id).stderr, options.tail ?? 200);
    },

    /**
     * The job's result.md: the file when this node ran the job (never through a symlink the agent planted), else the copy the store keeps once it succeeded.
     * @param {string} id
     * @returns {Promise<string | null>}
     */
    async readResult(id) {
      await get(id);
      const text = await readTextFile(paths.job(id).result);
      if (text !== null) return text;
      const row = await store.get("SELECT text FROM job_results WHERE job_id = ?", [id]);
      return row?.text ?? null;
    },

    /**
     * A worker's progress line (MCP report_progress); event only, nothing stored on the job row.
     * @param {string} id
     * @param {string} text
     * @param {{ by: string }} actor
     */
    async progress(id, text, actor) {
      const job = await get(id);
      const line = text.replace(/\s+/g, " ").trim().slice(0, 2000);
      if (!line) return;
      await tx.append(
        "job.progress",
        { kind: "job", id },
        { jobId: id, projectId: job.projectId, text: line, by: actor.by },
      );
    },

    /**
     * Finished jobs the orchestrator has not acknowledged yet (the waker nudges until they are).
     * @param {{ limit?: number }} [options]
     * @returns {Promise<Job[]>}
     */
    async unacked(options = {}) {
      const rows = await store.all(
        `SELECT * FROM jobs WHERE state IN (${FINISHED_STATES.map(() => "?").join(", ")}) AND finished_at IS NOT NULL
         ORDER BY finished_at DESC LIMIT 1000`,
        [...FINISHED_STATES],
      );
      return rows
        .filter((row) => !fromJson(row.metadata, {}).ackedAt)
        .slice(0, clampLimit(options.limit, 100, 1000))
        .map(toJob);
    },

    /**
     * @param {string[]} ids
     * @param {{ by: string }} actor
     * @returns {Promise<{ acked: string[] }>}
     */
    async ack(ids, actor) {
      const unique = [...new Set(ids)];
      return tx.run(async () => {
        /** @type {string[]} */
        const acked = [];
        const now = clock.now();
        for (const id of unique) {
          const row = await store.get(`SELECT metadata FROM jobs WHERE id = ?${forUpdate(store)}`, [id]);
          if (!row) throw notFound(`job ${id} not found`);
          const metadata = fromJson(row.metadata, {});
          if (metadata.ackedAt) continue;
          await store.run("UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?", [
            toJson({ ...metadata, ackedAt: now, ackedBy: actor.by }),
            now,
            id,
          ]);
          acked.push(id);
        }
        if (acked.length > 0) await tx.append("job.updated", null, { jobIds: acked, acked: true, by: actor.by });
        return { acked };
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createJobsService>} JobsService */
