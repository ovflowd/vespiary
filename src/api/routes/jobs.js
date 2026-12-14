import { z } from "zod";

import { notFound } from "../../core/errors.js";
import { readFrom } from "../../core/fs.js";
import { FINISHED_STATES, JOB_STATES } from "../../services/job-model.js";
import { requireRead, requireReadOrOwnJob } from "../auth/guard.js";
import { idParams, queryFlag, validate } from "../helpers.js";
import { openSse } from "../sse.js";

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext } from './index.js' */
/** @import { Services } from '../../services/index.js' */
/** @import { SseStream } from '../sse.js' */

const FOLLOW_POLL_MS = 1000;

const listQuery = z.object({
  state: z
    .union([z.enum(JOB_STATES), z.array(z.enum(JOB_STATES))])
    .optional()
    .transform((value) => (value === undefined ? undefined : [value].flat())),
  project: z.string().min(1).optional(),
  parent: z.string().min(1).optional(),
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const tailQuery = z.object({
  tail: z.coerce.number().int().min(0).max(100_000).optional(),
  follow: queryFlag,
});

/**
 * Streams a job file as SSE `chunk` events (initial tail, then appended complete lines) until the job is finished
 * and fully read, then sends `end`.
 * @param {{ request: FastifyRequest, reply: FastifyReply, services: Services, streams: Set<SseStream>, jobId: string,
 *   kind: 'output' | 'log', tail: number }} options
 */
async function follow({ request, reply, services, streams, jobId, kind, tail }) {
  const read = kind === "output" ? services.jobs.readOutput : services.jobs.readLog;
  const initial = await read(jobId, { tail });
  const files = services.jobs.files(jobId);
  const path = kind === "output" ? files.output : files.stderr;
  const stream = openSse(request, reply, { streams });
  if (initial.text) stream.send({ event: "chunk", data: { text: initial.text } });
  let offset = initial.size;
  let busy = false;
  const tick = async () => {
    if (busy || stream.closed()) return;
    busy = true;
    try {
      const chunk = await readFrom(path, offset);
      offset = chunk.offset;
      if (chunk.text) stream.send({ event: "chunk", data: { text: chunk.text } });
      else {
        const job = await services.jobs.get(jobId);
        if (/** @type {readonly string[]} */ (FINISHED_STATES).includes(job.state)) {
          stream.send({ event: "end", data: { state: job.state } });
          stream.close();
        }
      }
    } catch (error) {
      request.log.warn({ err: error, jobId }, "follow failed");
      stream.close();
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, FOLLOW_POLL_MS);
  stream.onClose(() => clearInterval(timer));
}

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerJobRoutes(app, { services, streams }) {
  app.get("/jobs", { preHandler: requireRead() }, async (request) => {
    const query = validate(listQuery, request.query, "query");
    const jobs = await services.jobs.list({
      state: query.state,
      project: query.project,
      parentId: query.parent,
      before: query.before,
      limit: query.limit,
    });
    return { jobs };
  });

  app.get("/jobs/:id", { preHandler: requireReadOrOwnJob() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.jobs.get(id);
  });

  for (const kind of /** @type {const} */ (["output", "log"])) {
    app.get(`/jobs/:id/${kind}`, { preHandler: requireReadOrOwnJob() }, async (request, reply) => {
      const { id } = validate(idParams, request.params, "params");
      const query = validate(tailQuery, request.query, "query");
      const tail = query.tail ?? 200;
      if (query.follow) {
        await follow({ request, reply, services, streams, jobId: id, kind, tail });
        return;
      }
      const read = kind === "output" ? services.jobs.readOutput : services.jobs.readLog;
      const result = await read(id, { tail });
      reply.type("text/plain; charset=utf-8");
      return result.text;
    });
  }

  app.get("/jobs/:id/result", { preHandler: requireReadOrOwnJob() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const text = await services.jobs.readResult(id);
    if (text === null) throw notFound(`job ${id} has no result yet`);
    reply.type("text/markdown; charset=utf-8");
    return text;
  });

  app.get("/jobs/:id/usage", { preHandler: requireReadOrOwnJob() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    await services.jobs.get(id);
    const totals = await services.usage.totals({ jobId: id });
    const byModel = await services.usage.summary({ by: "model", jobId: id });
    return { jobId: id, totals, byModel };
  });

  app.get("/jobs/:id/samples", { preHandler: requireReadOrOwnJob() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const query = validate(
      z.object({
        since: z.coerce.number().int().min(0).optional(),
        limit: z.coerce.number().int().min(1).max(10_000).optional(),
      }),
      request.query,
      "query",
    );
    const samples = await services.samples.list({ subjectKind: "job", subjectId: id, ...query });
    return { samples };
  });
}
