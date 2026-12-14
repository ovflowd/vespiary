import { stat } from "node:fs/promises";

import { invalid } from "../../core/errors.js";
import { requireAdmin, requireRead } from "../auth/guard.js";
import { audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * A local-folder project must name a folder that exists, as `vespiary init` checks too. Only on a standalone node:
 * in a cluster another node may run the job and have the folder.
 * @param {RouteContext['config']} config
 * @param {string | undefined} source
 */
async function assertFolder(config, source) {
  if (config.cluster.mode !== "standalone" || typeof source !== "string") return;
  const found = await stat(source).catch(() => null);
  if (!found?.isDirectory()) throw invalid(`${source} is not a folder on this machine`);
}

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerProjectRoutes(app, { services, config }) {
  app.get("/projects", { preHandler: requireRead() }, async () => {
    const projects = await services.projects.list();
    return { projects };
  });

  app.get("/projects/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.projects.get(id);
  });

  app.post("/projects", { preHandler: requireAdmin() }, async (request, reply) => {
    const body = /** @type {any} */ (request.body ?? {});
    if (body.sourceKind === "path") await assertFolder(config, body.source);
    const project = await services.projects.create(body);
    await audit(services, request, "project.create", project.id, request.body);
    reply.status(201);
    return project;
  });

  app.patch("/projects/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const body = /** @type {any} */ (request.body ?? {});
    const current = await services.projects.get(id);
    if (current.sourceKind === "path") await assertFolder(config, body.source);
    const project = await services.projects.update(id, body);
    await audit(services, request, "project.update", project.id, request.body);
    return project;
  });

  app.delete("/projects/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const project = await services.projects.get(id);
    await services.projects.remove(project.id);
    await audit(services, request, "project.delete", project.id, { name: project.name });
    reply.status(204);
  });
}
