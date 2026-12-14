import { z } from "zod";

import { PLATFORMS } from "../../config/settings.js";
import { requireAdmin, requireRead } from "../auth/guard.js";
import { audit, idParams, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const identityBody = z.strictObject({ platform: z.enum(PLATFORMS), id: z.string().trim().min(1).max(200) });

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerPeopleRoutes(app, { services }) {
  app.get("/people", { preHandler: requireRead() }, async () => {
    const people = await services.people.list();
    return { people };
  });

  app.get("/people/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    return services.people.get(id);
  });

  app.post("/people", { preHandler: requireAdmin() }, async (request, reply) => {
    const person = await services.people.create(/** @type {any} */ (request.body ?? {}));
    await audit(services, request, "person.create", person.id, request.body);
    reply.status(201);
    return person;
  });

  app.patch("/people/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(idParams, request.params, "params");
    const person = await services.people.update(id, /** @type {any} */ (request.body ?? {}));
    await audit(services, request, "person.update", person.id, request.body);
    return person;
  });

  app.delete("/people/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const person = await services.people.get(id);
    await services.people.remove(person.id);
    await audit(services, request, "person.delete", person.id, { name: person.name });
    reply.status(204);
  });

  app.post("/people/:id/identities", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const body = validate(identityBody, request.body, "body");
    const person = await services.people.link(id, body.platform, body.id);
    await audit(services, request, "person.link", person.id, body);
    reply.status(201);
    return person;
  });

  app.delete("/people/:id/identities/:platform/:platformId", { preHandler: requireAdmin() }, async (request) => {
    const params = validate(
      z.strictObject({ id: z.string().min(1), platform: z.enum(PLATFORMS), platformId: z.string().min(1).max(200) }),
      request.params,
      "params",
    );
    const person = await services.people.unlink(params.id, params.platform, params.platformId);
    await audit(services, request, "person.unlink", person.id, { platform: params.platform, id: params.platformId });
    return person;
  });

  app.post("/people/:id/link-code", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(idParams, request.params, "params");
    const body = validate(
      z.strictObject({
        ttlSec: z
          .number()
          .int()
          .min(60)
          .max(7 * 86_400)
          .optional(),
      }),
      request.body,
      "body",
    );
    const code = await services.people.createLinkCode(id, {
      ttlMs: body.ttlSec === undefined ? undefined : body.ttlSec * 1000,
    });
    await audit(services, request, "person.link-code", code.personId);
    reply.status(201);
    return code;
  });
}
