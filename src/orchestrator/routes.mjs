import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { actorOf, authOf } from '#api/auth/caller.mjs';
import {
  requireAdmin,
  requireEverywhere,
  requireWholeRead,
} from '#api/auth/guard.mjs';
import { readsEveryChat } from '#api/auth/scope/visibility.mjs';
import { expectedVersion } from '#api/revision.mjs';
import { validate } from '#api/validation.mjs';
import { effort } from '#config/effort.mjs';
import { providerId } from '#config/fields.mjs';
import {
  MAIN_ORCHESTRATOR,
  orchestratorFallbacks,
  orchestratorId,
  orchestratorInstanceSchema,
} from '#config/sections/agents.mjs';
import {
  forbidden,
  hasErrorCode,
  notFound,
  unavailable,
} from '#core/errors.mjs';

import { NOT_HERE, PANE_VIEW_LINES } from './constants.mjs';
import { consoleSince } from './conversation-since.mjs';
import {
  addInstancePatch,
  orchestratorSpecs,
  removeInstancePatch,
  updateInstancePatch,
} from './instances.mjs';
import { listMessages, dropMessage } from './message-queue.mjs';
import { streamPane } from './pane-stream.mjs';

/** @import { ConsoleSize } from '#web/lib/console-size.mjs' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { RouteContext } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Orchestrator } from './controller.mjs' */
/** @import { OrchestratorStatus } from './types.d.ts' */

/**
 * @typedef {object} Fleet
 * @property {(id: string) => Orchestrator | null} get - The controller of an
 * orchestrator, when it runs on this node
 * @property {(id: string) => string} tmuxSocket - The tmux socket an
 * orchestrator's session lives on
 * @property {(id: string) => string} tmuxSession - The tmux session it runs in
 */

/** @typedef {Settings['orchestrator']} OrchestratorSection */

const SESSION_ACTIONS = /** @type {const} */ (['start', 'stop', 'restart']);

export const dropBody = z.strictObject({
  messageId: z.string().regex(/^wake_[0-9a-hjkmnp-tv-z]{22}$/u),
});
export const nudgeBody = z.strictObject({
  text: z.string().trim().min(1).max(4000).optional(),
});
export const paneStreamQuery = z
  .object({
    columns: z.coerce.number().int().positive(),
    rows: z.coerce.number().int().positive(),
  })
  .partial();
export const paneQuery = z.object({
  lines: z.coerce.number().int().min(1).max(10_000).default(PANE_VIEW_LINES),
  view: z.enum(['raw', 'chat']).default('raw'),
});
export const orchestratorIdParams = z.object({ id: orchestratorId });
export const addBody = orchestratorInstanceSchema;
export const updateBody = z.strictObject({
  provider: providerId.optional(),
  effort,
  model: z.string().min(1).nullable().optional(),
  fallbacks: orchestratorFallbacks,
  accountFailover: z.boolean().optional(),
  account: z.string().min(1).nullable().optional(),
  mode: z.enum(['tmux', 'headless']).optional(),
  enabled: z.boolean().optional(),
});

/** How often an orchestrator change is retried when another landed first. */
const PATCH_ATTEMPTS = 5;

/**
 * Changes the orchestrator list as a compare-and-set on the section's
 * version: two changes at once (two adds) would otherwise both read the same
 * list and the second write would drop the first one's orchestrator. A lost
 * race rebuilds the patch from the list as it now stands.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {(section: OrchestratorSection) => Partial<OrchestratorSection>}
 * build - Makes the patch from the current section
 * @param {string} by - Who changes it
 * @param {number} [revision] - Revision of the edited section
 * @returns {Promise<number>} Saved section version
 */
export const patchOrchestrators = async (ctx, build, by, revision) => {
  const { settings } = ctx.services;
  for (let attempt = 1; ; attempt += 1) {
    const current = await settings.entry('orchestrator');
    const patch = build(/** @type {OrchestratorSection} */ (current.value));
    try {
      const saved = await settings.update('orchestrator', patch, {
        by,
        expectedVersion: revision ?? current.version,
      });

      return saved.version;
    } catch (error) {
      const raced =
        revision === undefined &&
        hasErrorCode(error, 'E_CONFLICT') &&
        attempt < PATCH_ATTEMPTS;
      if (!raced) {
        throw error;
      }
    }
  }
};

/**
 * The status of an orchestrator that does not run on this node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @param {string} id - The orchestrator
 * @returns {Promise<Record<string, unknown>>} The status
 */
const idleStatus = async (ctx, fleet, id) => {
  const section = await ctx.services.settings.get('orchestrator');
  const spec = orchestratorSpecs(section).find(item => item.id === id);
  if (!spec) {
    throw notFound(`orchestrator ${id} not found`);
  }

  return {
    id,
    state: 'stopped',
    active: false,
    leader: ctx.isLeader(),
    node: ctx.nodeId,
    enabled: spec.enabled,
    account: spec.account,
    accountFailover: spec.accountFailover,
    fallbacks: spec.fallbacks,
    provider: spec.provider,
    model: spec.model,
    effort: spec.effort,
    mode: spec.mode,
    session: null,
    attach: { socket: fleet.tmuxSocket(id), session: fleet.tmuxSession(id) },
  };
};

/**
 * An orchestrator's status, wherever it runs.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @param {string} id - The orchestrator
 * @returns {Promise<OrchestratorStatus | Record<string, unknown>>} The status
 */
const statusOf = (ctx, fleet, id) => {
  const instance = fleet.get(id);

  return instance ? instance.status() : idleStatus(ctx, fleet, id);
};

/**
 * The controller of an orchestrator, refusing off the node that runs it.
 *
 * @param {Fleet} fleet - The orchestrators of this node
 * @param {string} id - The orchestrator
 * @returns {Orchestrator} The controller
 */
const runningOf = (fleet, id) => {
  const instance = fleet.get(id);
  if (!instance) {
    throw unavailable(NOT_HERE);
  }

  return instance;
};

/**
 * Starts, stops or restarts a session.
 *
 * @param {Orchestrator} orchestrator - The controller
 * @param {(typeof SESSION_ACTIONS)[number]} action - What to do
 * @param {{ by: string }} actor - Who asked
 * @returns {Promise<OrchestratorStatus>} The status after it
 */
const runSessionAction = (orchestrator, action, actor) => {
  if (action === 'start') {
    return orchestrator.startSession(actor);
  }

  if (action === 'stop') {
    return orchestrator.stopSession(actor);
  }

  return orchestrator.restart(actor);
};

/**
 * The default orchestrator, which the `/orchestrator` routes act on.
 *
 * @returns {string} Its id
 */
const mainId = () => MAIN_ORCHESTRATOR;

/**
 * The orchestrator a `/orchestrators/:id` route names.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} Its id
 */
const idOfParams = request =>
  validate(orchestratorIdParams, request.params, 'params').id;

/**
 * @param {FastifyRequest} request - Stream handshake
 * @returns {{ columns: number; rows: number; } | undefined}
 * A complete viewer size, or undefined to retain the current size.
 */
const viewerSize = request => {
  const { columns, rows } = validate(paneStreamQuery, request.query, 'query');
  return columns && rows ? { columns, rows } : undefined;
};

/**
 * Mounts the status and doctor routes of one orchestrator
 * under a prefix: `/orchestrator` for `main`, as before there were several,
 * and `/orchestrators/:id` for each.
 *
 * @param {FastifyInstance} app - The API server
 * @param {RouteContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @param {{ prefix: string, idOf: (request: FastifyRequest) => string }}
 * mount - Where, and how a request names the orchestrator
 * @returns {void}
 */
const registerStatus = (app, ctx, fleet, { prefix, idOf }) => {
  app.get(`${prefix}/status`, { preHandler: requireWholeRead() }, request =>
    statusOf(ctx, fleet, idOf(request))
  );

  app.get(
    `${prefix}/doctor`,
    { preHandler: requireWholeRead() },
    async request => {
      const status = await statusOf(ctx, fleet, idOf(request));
      return { state: status.state, doctor: status.doctor ?? null };
    }
  );
};

/**
 * Refuses a console to whoever may not read every private chat in it.
 *
 * @param {RouteContext} ctx - Module context
 * @param {FastifyRequest} request - Who asks
 * @param {number} [since] - When the console's conversation began, if known
 * @returns {Promise<void>}
 */
const assertWatches = async (ctx, request, since) => {
  const open = await readsEveryChat(ctx.services, authOf(request), since);
  if (!open) {
    throw forbidden(
      'the console shows private chats of other people, so it is not served; they are those open or written in since its conversation began. Status, doctor and nudge still work, and on the server `vespiary orchestrator attach`'
    );
  }
};

/** Starting, stopping and waking an orchestrator is operations work. */
const operates = requireEverywhere('operate');

/**
 * Mount the session controls next to the read-only status routes.
 * @param {FastifyInstance} app - API server
 * @param {RouteContext} ctx - Module context
 * @param {Fleet} fleet - Local orchestrators
 * @param {Parameters<typeof registerStatus>[3]} mount - Instance selector
 */
const registerControls = (app, ctx, fleet, mount) => {
  registerStatus(app, ctx, fleet, mount);
  const { prefix, idOf } = mount;
  app.get(`${prefix}/pane`, { preHandler: requireAdmin() }, async request => {
    const { lines, view } = validate(paneQuery, request.query, 'query');
    const shown = fleet.get(idOf(request));
    await assertWatches(ctx, request, consoleSince(shown));

    return runningOf(fleet, idOf(request)).pane({ lines, view });
  });

  app.get(
    `${prefix}/pane/stream`,
    { config: { sessionProof: 'view' }, preHandler: requireAdmin() },
    async (request, reply) => {
      const id = idOf(request);
      const size = viewerSize(request);
      await assertWatches(ctx, request, consoleSince(fleet.get(id)));
      runningOf(fleet, id);
      await streamPane(request, reply, ctx, {
        size,
        /**
         * @param {ConsoleSize} [requested] - Viewer dimensions
         * @returns {Promise<boolean>}
         * Whether an attached client is controlling the resized console.
         */
        resize: requested => runningOf(fleet, id).resizeConsole(requested),
        id,
        /**
         * Capture the current session even after a restart.
         *
         * @returns {Promise<{ text: string;
         * columns?: number;
         * height?: number;
         * mode: 'tmux' | 'headless';
         * }>}
         * The latest styled pane with its session mode and available
         * dimensions.
         */
        capture: () => runningOf(fleet, id).pane({ ansi: true, lines: 2000 }),
        /** @returns {number|undefined} When its conversation began */
        since: () => consoleSince(fleet.get(id)),
      });
    }
  );

  for (const action of SESSION_ACTIONS) {
    app.post(`${prefix}/${action}`, { preHandler: operates }, async request => {
      const id = idOf(request);
      const orchestrator = runningOf(fleet, id);
      const status = await runSessionAction(
        orchestrator,
        action,
        actorOf(request)
      );
      await audit(ctx.services, request, {
        action: `orchestrator.${action}`,
        target: ctx.nodeId,
        data: { orchestrator: id },
      });

      return status;
    });
  }

  registerMessages(app, ctx, fleet, mount);
};

/**
 * @param {FastifyInstance} app - API server
 * @param {RouteContext} ctx - Module context
 * @param {Fleet} fleet - Local controllers
 * @param {Parameters<typeof registerStatus>[3]} mount - Session selector
 */
const registerMessages = (app, ctx, fleet, { prefix, idOf }) => {
  app.get(
    `${prefix}/messages`,
    { preHandler: requireAdmin() },
    async request => {
      const { runtime } = runningOf(fleet, idOf(request));
      const messages = await runtime.serial(() => listMessages(runtime));
      return { messages };
    }
  );

  app.post(
    `${prefix}/messages/drop`,
    { preHandler: requireAdmin() },
    async request => {
      const id = idOf(request);
      const { messageId } = validate(dropBody, request.body, 'body');
      const { runtime } = runningOf(fleet, id);
      await runtime.serial(async () => {
        const leading = await runtime.stillLeader('dropping a queued message');
        if (!leading) {
          throw unavailable(NOT_HERE);
        }
        await dropMessage(runtime, messageId);
      });
      await audit(ctx.services, request, {
        action: 'orchestrator.message.drop',
        target: messageId,
        data: { orchestrator: id },
      });
      return { ok: true };
    }
  );

  app.post(`${prefix}/nudge`, { preHandler: operates }, async request => {
    const id = idOf(request);
    const { text } = validate(nudgeBody, request.body, 'body');

    // The orchestrator takes a message as coming from an admin of Vespiary.
    if (text && authOf(request).role !== 'admin') {
      throw forbidden(
        'only an owner may send a message: nudge without one to wake it'
      );
    }

    const result = await runningOf(fleet, id).nudge({
      by: actorOf(request).by,
      text,
    });
    await audit(ctx.services, request, {
      action: 'orchestrator.nudge',
      target: ctx.nodeId,
      data: { message: Boolean(text), orchestrator: id, text },
    });

    return result;
  });
};

/**
 * Mounts the routes that list and add orchestrators. The list
 * lives in the `orchestrator` settings section, so a change reaches the
 * leader through `settings.changed` like any other.
 *
 * @param {FastifyInstance} app - The API server
 * @param {ModuleContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @returns {void}
 */
const registerFleet = (app, ctx, fleet) => {
  const { settings } = ctx.services;

  app.get('/orchestrators', { preHandler: requireWholeRead() }, async () => {
    const entry = await settings.entry('orchestrator');
    const section = entry.value;
    const orchestrators = [];
    for (const spec of orchestratorSpecs(section)) {
      const status = await statusOf(ctx, fleet, spec.id);
      orchestrators.push({ ...status, revision: entry.version });
    }

    return { routing: section.routing, orchestrators };
  });

  app.post('/orchestrators', { preHandler: requireAdmin() }, async request => {
    const input = validate(addBody, request.body, 'body');
    await patchOrchestrators(
      ctx,
      section => addInstancePatch(section, input),
      actorOf(request).by
    );
    await audit(ctx.services, request, {
      action: 'orchestrator.add',
      target: input.id,
      data: { provider: input.provider },
    });

    return statusOf(ctx, fleet, input.id);
  });
};

/**
 * Mounts the routes that change and remove an orchestrator.
 *
 * @param {FastifyInstance} app - The API server
 * @param {ModuleContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @returns {void}
 */
const registerFleetChanges = (app, ctx, fleet) => {
  app.patch(
    '/orchestrators/:id',
    { preHandler: requireAdmin() },
    async request => {
      const { id } = validate(orchestratorIdParams, request.params, 'params');
      const changes = validate(updateBody, request.body, 'body');
      const revision = await patchOrchestrators(
        ctx,
        section => updateInstancePatch(section, id, changes),
        actorOf(request).by,
        expectedVersion(request)
      );
      await audit(ctx.services, request, {
        action: 'orchestrator.update',
        target: id,
        data: { fields: Object.keys(changes) },
      });

      const status = await statusOf(ctx, fleet, id);
      return { ...status, revision };
    }
  );

  app.delete(
    '/orchestrators/:id',
    { preHandler: requireAdmin() },
    async request => {
      const { id } = validate(orchestratorIdParams, request.params, 'params');
      await patchOrchestrators(
        ctx,
        section => removeInstancePatch(section, id),
        actorOf(request).by
      );
      await ctx.services.board.dropSection(id, actorOf(request));
      await audit(ctx.services, request, {
        action: 'orchestrator.remove',
        target: id,
      });

      return { ok: true };
    }
  );
};

/**
 * Mounts the orchestrator routes. Off the leader they report the
 * orchestrators as not running here and refuse actions.
 *
 * @param {FastifyInstance} app - The API server
 * @param {RouteContext} ctx - The module context
 * @param {Fleet} fleet - The orchestrators of this node
 * @returns {void}
 */
export const registerRoutes = (app, ctx, fleet) => {
  registerControls(app, ctx, fleet, { prefix: '/orchestrator', idOf: mainId });
  registerControls(app, ctx, fleet, {
    prefix: '/orchestrators/:id',
    idOf: idOfParams,
  });
  registerFleet(app, ctx, fleet);
  registerFleetChanges(app, ctx, fleet);
};
