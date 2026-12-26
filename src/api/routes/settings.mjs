import { z } from 'zod';

import { SECTION_SCHEMAS, SETTINGS_SECTIONS } from '#config/settings.mjs';
import { invalid } from '#core/errors.mjs';
import { reviewSettings } from '#integrations/terms.mjs';
import { refuseCodexOffWhileLive } from '#runners/codex/settings-guard.mjs';

import { audit } from '../audit.mjs';
import { actorOf } from '../auth/caller.mjs';
import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { expectedVersion } from '../revision.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const sectionParams = z.strictObject({
  section: z.string().min(1).max(64),
});

export const objectBody = z.record(z.string(), z.unknown());

// A write that would end live work, such as turning Codex runners off
// while they run, needs `?force=true`; the CLI and the dashboard ask first.
export const writeQuery = z.object({ force: queryFlag });

/**
 * @param {FastifyRequest} request - Batch request
 * @param {string[]} sections - Sections in the request body
 * @returns {Record<string, number>}
 * Expected revisions by section, empty when If-Match is absent.
 */
const expectedVersions = (request, sections) => {
  const header = request.headers['if-match'];
  if (header === undefined) {
    return {};
  }

  const versions = Object.fromEntries(
    String(header)
      .split(',')
      .map(tag => {
        const match = /^"([a-zA-Z]+):(\d+)"$/.exec(tag.trim());
        if (!match || !sections.includes(match[1])) {
          throw invalid('If-Match must list section versions, e.g. "swarm:3"');
        }
        return [match[1], Number(match[2])];
      })
  );
  if (Object.keys(versions).length !== sections.length) {
    throw invalid('If-Match must include a version for each changed section');
  }
  return versions;
};

/**
 * JSON Schema per section (input shape) so the dashboard can render forms and
 * the CLI can validate paths.
 *
 * @returns {Record<string, unknown>} The schema of every section
 */
const settingsJsonSchema = () =>
  Object.fromEntries(
    SETTINGS_SECTIONS.map(section => [
      section,
      z.toJSONSchema(SECTION_SCHEMAS[section], {
        io: 'input',
        unrepresentable: 'any',
      }),
    ])
  );

/**
 * Keys settings entries by section.
 *
 * @param {{ section: string }[]} entries - The entries
 * @returns {{ sections: Record<string, unknown> }} The entries by section
 */
const bySection = entries => ({
  sections: Object.fromEntries(entries.map(entry => [entry.section, entry])),
});

/**
 * Every settings section with its version.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<{ sections: Record<string, unknown> }>} The sections
 */
const listSettings = async ctx => {
  const entries = await ctx.services.settings.entries();

  return bySection(entries);
};

/**
 * One section, with its version as ETag.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<{ version: number }>} The section entry
 */
const getSection = async (ctx, request, reply) => {
  const { section } = validate(sectionParams, request.params, 'params');
  const entry = await ctx.services.settings.entry(section);

  reply.header('etag', `"${entry.version}"`);

  return entry;
};

/**
 * Patches several sections at once.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ sections: Record<string, unknown> }>} The changed
 * sections
 */
const patchSettings = async (ctx, request) => {
  const patches = validate(objectBody, request.body, 'body');
  const { force } = validate(writeQuery, request.query, 'query');
  const save = await reviewSettings(ctx.services, request, patches);
  const sections = Object.keys(patches);

  if (sections.length === 0) {
    throw invalid('nothing to change');
  }

  for (const section of sections) {
    await refuseCodexOffWhileLive(ctx.services, {
      section,
      value: patches[section],
      replace: false,
      force,
    });
  }

  const entries = await ctx.services.settings.updateMany(patches, {
    ...actorOf(request),
    versions: expectedVersions(request, sections),
  });

  await save();
  await audit(ctx.services, request, {
    action: 'settings.update',
    target: sections.join(','),
    data: patches,
  });

  return bySection(entries);
};

/**
 * A handler that patches or replaces one section, honouring `If-Match`.
 *
 * @param {{ replace: boolean }} mode - Whether the body replaces the section
 * @returns {RouteSpec['handler']} The handler
 */
const writeSection = ({ replace }) =>
  async function writeSectionHandler(ctx, request, reply) {
    const { section } = validate(sectionParams, request.params, 'params');
    const value = validate(objectBody, request.body, 'body');
    const save = await reviewSettings(ctx.services, request, value, section);
    const { force } = validate(writeQuery, request.query, 'query');

    await refuseCodexOffWhileLive(ctx.services, {
      section,
      value,
      replace,
      force,
    });

    const entry = await ctx.services.settings.update(section, value, {
      ...actorOf(request),
      expectedVersion: expectedVersion(request),
      ...(replace ? { replace: true } : {}),
    });

    await save();
    await audit(ctx.services, request, {
      action: replace ? 'settings.replace' : 'settings.update',
      target: section,
      data: value,
    });

    reply.header('etag', `"${entry.version}"`);

    return entry;
  };

/**
 * Settings: read by the read roles, changed by admins.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerSettingsRoutes = async (app, ctx) => {
  const schemaDocument = { sections: settingsJsonSchema() };

  /**
   * The JSON Schema of every section, built once at start.
   *
   * @returns {Promise<{ sections: Record<string, unknown> }>} The schemas
   */
  const getSchema = async () => schemaDocument;

  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/settings',
      preHandler: requireRead(),
      handler: listSettings,
    },
    {
      method: 'GET',
      url: '/settings/schema',
      preHandler: requireRead(),
      handler: getSchema,
    },
    {
      method: 'GET',
      url: '/settings/:section',
      preHandler: requireRead(),
      handler: getSection,
    },
    {
      method: 'PATCH',
      url: '/settings',
      preHandler: requireAdmin(),
      handler: patchSettings,
    },
    {
      method: 'PATCH',
      url: '/settings/:section',
      preHandler: requireAdmin(),
      handler: writeSection({ replace: false }),
    },
    {
      method: 'PUT',
      url: '/settings/:section',
      preHandler: requireAdmin(),
      handler: writeSection({ replace: true }),
    },
  ]);
};
