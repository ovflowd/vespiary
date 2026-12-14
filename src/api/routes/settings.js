import { z } from "zod";

import { SECTION_SCHEMAS, SETTINGS_SECTIONS } from "../../config/settings.js";
import { invalid } from "../../core/errors.js";
import { requireAdmin, requireRead } from "../auth/guard.js";
import { actorOf, audit, validate } from "../helpers.js";

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext } from './index.js' */

const sectionParams = z.strictObject({ section: z.string().min(1).max(64) });

/**
 * `If-Match: "3"`, `W/"3"` or `3` → 3. Absent → undefined (no concurrency check).
 * @param {FastifyRequest} request
 * @returns {number | undefined}
 */
function expectedVersion(request) {
  const header = request.headers["if-match"];
  if (header === undefined) return undefined;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(String(header).trim());
  if (!match) throw invalid('If-Match must be a settings version, e.g. "3"');
  return Number(match[1]);
}

/**
 * JSON Schema per section (input shape) so the dashboard can render forms and the CLI can validate paths.
 */
function settingsJsonSchema() {
  return Object.fromEntries(
    SETTINGS_SECTIONS.map((section) => [
      section,
      z.toJSONSchema(SECTION_SCHEMAS[section], { io: "input", unrepresentable: "any" }),
    ]),
  );
}

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerSettingsRoutes(app, { services }) {
  const schemaDocument = settingsJsonSchema();

  app.get("/settings", { preHandler: requireRead() }, async () => {
    const entries = await services.settings.entries();
    return { sections: Object.fromEntries(entries.map((entry) => [entry.section, entry])) };
  });

  app.get("/settings/schema", { preHandler: requireRead() }, async () => ({ sections: schemaDocument }));

  app.get("/settings/:section", { preHandler: requireRead() }, async (request, reply) => {
    const { section } = validate(sectionParams, request.params, "params");
    const entry = await services.settings.entry(section);
    reply.header("etag", `"${entry.version}"`);
    return entry;
  });

  app.patch("/settings", { preHandler: requireAdmin() }, async (request) => {
    const patches = validate(z.record(z.string(), z.unknown()), request.body, "body");
    if (Object.keys(patches).length === 0) throw invalid("nothing to change");
    const entries = await services.settings.updateMany(patches, actorOf(request));
    await audit(services, request, "settings.update", Object.keys(patches).join(","), patches);
    return { sections: Object.fromEntries(entries.map((entry) => [entry.section, entry])) };
  });

  app.patch("/settings/:section", { preHandler: requireAdmin() }, async (request, reply) => {
    const { section } = validate(sectionParams, request.params, "params");
    const patch = validate(z.record(z.string(), z.unknown()), request.body, "body");
    const entry = await services.settings.update(section, patch, {
      ...actorOf(request),
      expectedVersion: expectedVersion(request),
    });
    await audit(services, request, "settings.update", section, patch);
    reply.header("etag", `"${entry.version}"`);
    return entry;
  });

  app.put("/settings/:section", { preHandler: requireAdmin() }, async (request, reply) => {
    const { section } = validate(sectionParams, request.params, "params");
    const value = validate(z.record(z.string(), z.unknown()), request.body, "body");
    const entry = await services.settings.update(section, value, {
      ...actorOf(request),
      expectedVersion: expectedVersion(request),
      replace: true,
    });
    await audit(services, request, "settings.replace", section, value);
    reply.header("etag", `"${entry.version}"`);
    return entry;
  });
}
