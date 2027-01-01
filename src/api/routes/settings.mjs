import { z } from 'zod';

import {
  assertNoTokenCutsChat,
  assertNoTokenSignIn,
} from '#access/no-token.mjs';
import { assertConfirmed } from '#access/sensitive.mjs';
import { primaryRules } from '#cluster/primary-rules.mjs';
import { SECTION_SCHEMAS, SETTINGS_SECTIONS } from '#config/settings.mjs';
import { forbidden, hasErrorCode, invalid } from '#core/errors.mjs';
import { reviewSettings, withoutTerms } from '#integrations/terms.mjs';
import { refuseCodexOffWhileLive } from '#runners/codex/settings-guard.mjs';
import { withoutChatIdentities } from '#services/chat-identities.mjs';
import { managerSettings, ownerSettings } from '#services/settings-owners.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf, sessionPerson } from '../auth/caller.mjs';
import { readableBy, requireEverywhere, requireRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { expectedVersion } from '../revision.mjs';
import { settingsAction, windowChange } from '../sensitive-words.mjs';
import { validate } from '../validation.mjs';
import { ownerLoosening } from './landing-confirm.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { SettingsChange } from '#services/types.d.ts' */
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
 * What a satellite's primary sets of a section, beside its own value, which
 * the rules do not change.
 *
 * @param {{ section: string }} entry - The node's own entry
 * @param {Record<string, unknown> | null} rules - The primary's rules, if any
 * @returns {{ fromPrimary?: unknown }} The primary's part
 */
const fromPrimary = ({ section }, rules) =>
  rules && Object.hasOwn(rules, section) ? { fromPrimary: rules[section] } : {};

/**
 * Every settings section with its version.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ sections: Record<string, unknown> }>} The sections
 */
const listSettings = async (ctx, request) => {
  const entries = await ctx.services.settings.entries();
  const rules = await primaryRules(ctx);

  return readableBy(
    authOf(request),
    bySection(
      entries.map(entry => ({ ...entry, ...fromPrimary(entry, rules) }))
    )
  );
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
  const rules = await primaryRules(ctx);

  reply.header('etag', `"${entry.version}"`);

  return readableBy(authOf(request), {
    ...entry,
    ...fromPrimary(entry, rules),
  });
};

/**
 * Refuses the settings only an owner of the server changes, and those no
 * token does.
 *
 * @param {ReturnType<typeof authOf>} auth - The caller
 * @param {SettingsChange[]} changes - The sections, before and after
 * @returns {void}
 */
const assertMayChange = (auth, changes) => {
  assertNoTokenSignIn(auth, changes);
  assertNoTokenCutsChat(auth, changes);

  if (auth.role === 'admin') {
    return;
  }

  const beyond = changes.flatMap(({ section, before, after }) =>
    ownerSettings(section, before, after)
  );

  if (beyond.length > 0) {
    throw forbidden(`only an owner may change ${beyond.join(', ')}`);
  }
};

/**
 * A section as written, its WhatsApp group ids put back where a manager saves
 * the masked one they were shown.
 *
 * @param {RouteContext} ctx - The route context
 * @param {string} section - The section
 * @param {any} value - What is written
 * @returns {Promise<any>} The value to save
 */
const withSavedGroups = async (ctx, section, value) => {
  if (section !== 'messaging' || !Array.isArray(value?.channels)) {
    return value;
  }

  const { channels } = await ctx.services.settings.get('messaging');
  const saved = new Map(channels.map(channel => [channel.id, channel.group]));

  return {
    ...value,
    channels: value.channels.map((/** @type {any} */ channel) => {
      const group = saved.get(channel?.id);

      return group && channel.group === withoutChatIdentities(group)
        ? { ...channel, group }
        : channel;
    }),
  };
};

/**
 * What a write of settings does that is for owners, before the review of
 * terms that comes with it is used up. The write checks again for itself
 * (`confirmedWrite`).
 *
 * @param {RouteContext} ctx - The route context
 * @param {ReturnType<typeof authOf>} auth - The caller
 * @param {[string, unknown][]} writes - The sections and their new values
 * @param {{ replace?: boolean }} [mode] - Whether they are replaced
 * @returns {Promise<SensitiveAction | null>} The action; null for one the
 * write will refuse as invalid
 */
const previewAction = async (ctx, auth, writes, mode) => {
  const changes = [];

  try {
    for (const [section, value] of writes) {
      const written = await withSavedGroups(ctx, section, value);
      const change = await ctx.services.settings.preview(
        section,
        written,
        mode
      );

      changes.push(change);
    }
  } catch (error) {
    if (hasErrorCode(error, 'E_INVALID')) {
      return null;
    }

    throw error;
  }

  // Before any passkey is asked for, or a review of terms is used up.
  assertMayChange(auth, changes);

  return settingsAction(changes);
};

/**
 * What a patch of several sections does that is for owners.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const patches = (ctx, request) =>
  previewAction(
    ctx,
    authOf(request),
    Object.entries(withoutTerms(request.body) ?? {})
  );

/**
 * What a write of one section does that is for owners.
 *
 * @param {{ replace: boolean }} mode - Whether the body replaces the section
 * @returns {NonNullable<RouteSpec['sensitive']>['action']} The action's
 * reader
 */
const writes = mode => (ctx, request) => {
  const { section } = validate(sectionParams, request.params, 'params');

  return previewAction(
    ctx,
    authOf(request),
    [[section, withoutTerms(request.body)]],
    mode
  );
};

/**
 * The check inside a write of settings: the old and new values are compared
 * there, so nothing slips in between.
 *
 * @param {ModuleContext} ctx - The route context
 * @param {Pick<FastifyRequest,'auth'>} request - The request
 * @returns {(changes: SettingsChange[]) => Promise<void>} The check
 */
export const confirmedWrite = (ctx, request) => async changes => {
  const auth = authOf(request);

  assertMayChange(auth, changes);
  await assertConfirmed(ctx, auth, settingsAction(changes));
};

/**
 * The check inside a write of a settings route, which also notes what the
 * write does to the confirmation window, for the audit log.
 *
 * @param {ModuleContext} ctx - The route context
 * @param {Pick<FastifyRequest,'auth'>} request - The request
 * @param {object} noted - Gets what `windowChange` says
 * @returns {ReturnType<typeof confirmedWrite>} The check
 */
const auditedWrite = (ctx, request, noted) => {
  const check = confirmedWrite(ctx, request);

  return async changes => {
    await check(changes);
    Object.assign(noted, windowChange(changes));
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {string[]} sections - The sections about to be written
 * @returns {Promise<{ landingBefore?: object }>} The landing approval rule as
 * it was, which the audit log keeps next to the new one
 */
const ruleBefore = async (ctx, sections) => {
  if (!sections.includes('landing')) {
    return {};
  }
  const landingBefore = await ctx.services.settings.get('landing');
  return { landingBefore };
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
  const values = validate(objectBody, request.body, 'body');
  const { force } = validate(writeQuery, request.query, 'query');
  const save = await reviewSettings(ctx.services, request, values);
  const sections = Object.keys(values);

  if (sections.length === 0) {
    throw invalid('nothing to change');
  }

  for (const section of sections) {
    await refuseCodexOffWhileLive(ctx.services, {
      section,
      value: values[section],
      replace: false,
      force,
    });
  }

  const landing = await ruleBefore(ctx, sections);
  const written = { ...values };

  if (Object.hasOwn(written, 'messaging')) {
    written.messaging = await withSavedGroups(
      ctx,
      'messaging',
      written.messaging
    );
  }

  const noted = {};
  const entries = await ctx.services.settings.updateMany(written, {
    ...actorOf(request),
    person: sessionPerson(authOf(request)),
    versions: expectedVersions(request, sections),
    check: auditedWrite(ctx, request, noted),
    confirmLoosening: ownerLoosening(ctx, authOf(request)),
  });

  await save();
  await audit(ctx.services, request, {
    action: 'settings.update',
    target: sections.join(','),
    data: { ...values, ...landing, ...noted },
  });

  return readableBy(authOf(request), bySection(entries));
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

    const landing = await ruleBefore(ctx, [section]);
    const written = await withSavedGroups(ctx, section, value);
    const noted = {};
    const entry = await ctx.services.settings.update(section, written, {
      ...actorOf(request),
      person: sessionPerson(authOf(request)),
      expectedVersion: expectedVersion(request),
      ...(replace ? { replace: true } : {}),
      check: auditedWrite(ctx, request, noted),
      confirmLoosening: ownerLoosening(ctx, authOf(request)),
    });

    await save();
    await audit(ctx.services, request, {
      action: replace ? 'settings.replace' : 'settings.update',
      target: section,
      data: { ...value, ...landing, ...noted },
    });

    reply.header('etag', `"${entry.version}"`);

    return readableBy(authOf(request), entry);
  };

/**
 * Settings: read by the read roles, changed by who manages every project,
 * who may not change what is for owners.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerSettingsRoutes = async (app, ctx) => {
  const schemaDocument = {
    sections: settingsJsonSchema(),
    managers: managerSettings(),
  };

  /**
   * The JSON Schema of every section, built once at start.
   *
   * @returns {Promise<typeof schemaDocument>} The schemas, and what is not only
   * an owner's to set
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
      preHandler: requireEverywhere('manage'),
      sensitive: {
        lines: ['commands', 'landing', 'confirmation'],
        action: patches,
      },
      handler: patchSettings,
    },
    {
      method: 'PATCH',
      url: '/settings/:section',
      preHandler: requireEverywhere('manage'),
      sensitive: {
        lines: ['commands', 'landing', 'confirmation'],
        action: writes({ replace: false }),
      },
      handler: writeSection({ replace: false }),
    },
    {
      method: 'PUT',
      url: '/settings/:section',
      preHandler: requireEverywhere('manage'),
      sensitive: {
        lines: ['commands', 'landing', 'confirmation'],
        action: writes({ replace: true }),
      },
      handler: writeSection({ replace: true }),
    },
  ]);
};
