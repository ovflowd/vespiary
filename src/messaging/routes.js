import { toString as qrToString } from "qrcode";
import { z } from "zod";

import { requireAdmin, requireRead, requireRole } from "../api/auth/guard.js";
import { actorOf, audit, validate } from "../api/helpers.js";
import { channelSchema, PLATFORMS } from "../config/settings.js";
import { conflict, isVespiaryError, notFound, unavailable } from "../core/errors.js";
import { buildBrief } from "./brief.js";
import { enqueueInternal, enqueueNotification } from "./outbox.js";
import { PLATFORM_SPECS } from "./platforms/index.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '../modules.js' */
/** @import { Hub } from './hub.js' */
/** @import { ChannelConfig, PairingInfo } from './model.js' */

const UPDATE_RETRIES = 3;

const channelParams = z.strictObject({ id: z.string().min(1).max(64) });
const secretKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);

const createBody = channelSchema.extend({ id: channelSchema.shape.id.optional() });

const patchBody = z.strictObject({
  label: z.string().max(120).optional(),
  enabled: z.boolean().optional(),
  group: z.string().min(1).nullable().optional(),
  progress: z.boolean().optional(),
  commands: z.boolean().optional(),
  dm: z.boolean().optional(),
  secrets: z.record(secretKey, z.string().min(1).nullable()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

const qrQuery = z.strictObject({ format: z.enum(["raw", "svg", "terminal"]).default("raw") });
const pairBody = z.strictObject({
  phone: z
    .string()
    .regex(/^\+?[\d\s()-]{7,24}$/)
    .nullable()
    .optional(),
  format: z.enum(["raw", "svg", "terminal"]).default("raw"),
});
const testBody = z.strictObject({ text: z.string().trim().min(1).max(2000).optional() });
const groupBody = z.strictObject({ group: z.string().trim().min(1).max(300).nullable() });

/**
 * The configured part of a channel's view, always from the settings just read: the hub reloads them on its own
 * schedule, so its copy can lag a moment behind an update.
 * @param {ChannelConfig} config
 */
function configView(config) {
  return {
    id: config.id,
    platform: config.platform,
    label: config.label,
    enabled: config.enabled,
    group: config.group,
    progress: config.progress,
    commands: config.commands,
    dm: config.dm,
  };
}

/**
 * QR payloads are rendered here so the dashboard (SVG) and the CLI (terminal) need no QR code of their own.
 * @param {PairingInfo} info
 * @param {'raw' | 'svg' | 'terminal'} format
 */
async function renderPairing(info, format) {
  if (!info.qr || format === "raw") return info;
  if (format === "svg") {
    const svg = await qrToString(info.qr, { type: "svg", margin: 2 });
    return { ...info, svg };
  }
  const terminal = await qrToString(info.qr, { type: "terminal", small: true });
  return { ...info, terminal };
}

/**
 * Messaging routes, mounted under /api/v1 on every node. Channel configuration goes through the settings service
 * (shared store, any node); live operations need the leader, where the connections are.
 * @param {FastifyInstance} app
 * @param {ModuleContext} ctx
 * @param {() => Hub | null} getHub
 */
export async function registerMessagingRoutes(app, ctx, getHub) {
  const { services } = ctx;

  const hub = () => {
    const current = getHub();
    if (!current) throw unavailable("messaging runs on the cluster leader; ask that node");
    return current;
  };

  /**
   * Read-modify-write of `messaging.channels` with optimistic concurrency.
   * @param {(channels: ChannelConfig[]) => ChannelConfig[]} change
   * @param {string} by
   */
  const updateChannels = async (change, by) => {
    for (let attempt = 1; ; attempt++) {
      const entry = await services.settings.entry("messaging");
      const value = /** @type {import('./model.js').MessagingSettings} */ (entry.value);
      const channels = change(structuredClone(value.channels));
      try {
        const updated = await services.settings.update(
          "messaging",
          { channels },
          { by, expectedVersion: entry.version },
        );
        return /** @type {import('./model.js').MessagingSettings} */ (updated.value).channels;
      } catch (error) {
        if (attempt >= UPDATE_RETRIES || !isVespiaryError(error) || error.code !== "E_CONFLICT") throw error;
      }
    }
  };

  /**
   * Status of a channel as last reported by the leader (from the events table), for nodes that are not the leader.
   * @param {ChannelConfig} config
   */
  const reportedStatus = async (config) => {
    const event = await services.eventsLog.latest("messaging.status", { subjectId: config.id });
    return {
      ...configView(config),
      status: config.enabled ? String(event?.data.status ?? "stopped") : "disabled",
      detail: typeof event?.data.detail === "string" ? event.data.detail : null,
      account: typeof event?.data.account === "string" ? event.data.account : null,
      since: event?.at ?? null,
      manualDown: false,
      capabilities: null,
      stats: null,
      reportedBy: event?.nodeId ?? null,
    };
  };

  /** @param {string} id */
  const describe = async (id) => {
    const current = getHub();
    const messaging = await services.settings.get("messaging");
    const config = messaging.channels.find((channel) => channel.id === id);
    if (!config) throw notFound(`messaging channel ${id} not found`);
    if (current?.runtime(id)) {
      const live = current.describe(id);
      return { ...live, ...configView(config), status: config.enabled ? live.status : "disabled" };
    }
    if (current && !config.enabled) {
      return {
        ...configView(config),
        status: "disabled",
        detail: null,
        account: null,
        since: null,
        manualDown: false,
        capabilities: null,
        stats: null,
      };
    }
    return reportedStatus(config);
  };

  app.get("/messaging/channels", { preHandler: requireRead() }, async () => {
    const messaging = await services.settings.get("messaging");
    const channels = [];
    for (const config of messaging.channels) {
      const described = await describe(config.id);
      channels.push({ ...described, secrets: config.secrets, options: config.options });
    }
    return { channels };
  });

  app.post("/messaging/channels", { preHandler: requireAdmin() }, async (request, reply) => {
    const input = validate(createBody, request.body, "channel");
    const { by } = actorOf(request);
    let id = input.id;
    const channels = await updateChannels((list) => {
      if (!id) {
        const taken = new Set(list.map((channel) => channel.id));
        id = input.platform;
        for (let n = 2; taken.has(id); n++) id = `${input.platform}-${n}`;
      }
      if (list.some((channel) => channel.id === id)) throw conflict(`messaging channel ${id} already exists`);
      return [...list, { ...input, id: /** @type {string} */ (id) }];
    }, by);
    const created = /** @type {ChannelConfig} */ (channels.find((channel) => channel.id === id));
    await audit(services, request, "messaging.channel.create", created.id, { platform: created.platform });
    reply.status(201);
    return created;
  });

  app.get("/messaging/channels/:id", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const messaging = await services.settings.get("messaging");
    const config = messaging.channels.find((channel) => channel.id === id);
    if (!config) throw notFound(`messaging channel ${id} not found`);
    const described = await describe(id);
    return { ...described, secrets: config.secrets, options: config.options };
  });

  app.patch("/messaging/channels/:id", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const patch = validate(patchBody, request.body, "channel update");
    const channels = await updateChannels((list) => {
      const index = list.findIndex((channel) => channel.id === id);
      const current = list[index];
      if (!current) throw notFound(`messaging channel ${id} not found`);
      const secrets = { ...current.secrets };
      for (const [key, value] of Object.entries(patch.secrets ?? {})) {
        if (value === null) delete secrets[key];
        else secrets[key] = value;
      }
      const { secrets: _secrets, options, ...rest } = patch;
      list[index] = { ...current, ...rest, secrets, options: { ...current.options, ...options } };
      return list;
    }, actorOf(request).by);
    const { secrets: changedSecrets, ...visible } = patch;
    await audit(services, request, "messaging.channel.update", id, {
      ...visible,
      replacedKeys: changedSecrets ? Object.keys(changedSecrets) : undefined,
    });
    return channels.find((channel) => channel.id === id);
  });

  app.delete("/messaging/channels/:id", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(channelParams, request.params, "params");
    await updateChannels((list) => {
      if (!list.some((channel) => channel.id === id)) throw notFound(`messaging channel ${id} not found`);
      return list.filter((channel) => channel.id !== id);
    }, actorOf(request).by);
    await services.kv.clear(`messaging:${id}`);
    await audit(services, request, "messaging.channel.delete", id);
    reply.status(204);
  });

  app.post("/messaging/channels/:id/group", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const { group } = validate(groupBody, request.body, "group");
    const channels = await updateChannels((list) => {
      const current = list.find((channel) => channel.id === id);
      if (!current) throw notFound(`messaging channel ${id} not found`);
      current.group = group;
      return list;
    }, actorOf(request).by);
    await audit(services, request, "messaging.channel.group", id, { group });
    return channels.find((channel) => channel.id === id);
  });

  app.get("/messaging/channels/:id/status", { preHandler: requireRead() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    return describe(id);
  });

  app.post("/messaging/channels/:id/test", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const { text } = validate(testBody, request.body, "test");
    const result = await hub().test(id, text);
    await audit(services, request, "messaging.channel.test", id);
    return result;
  });

  app.post("/messaging/channels/:id/pair", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const body = validate(pairBody, request.body, "pairing");
    const info = await hub().pair(id, { phone: body.phone ?? null });
    await audit(services, request, "messaging.channel.pair", id, { byCode: Boolean(body.phone) });
    return renderPairing(info, body.format);
  });

  app.get("/messaging/channels/:id/qr", { preHandler: requireAdmin() }, async (request, reply) => {
    const { id } = validate(channelParams, request.params, "params");
    const { format } = validate(qrQuery, request.query, "query");
    reply.header("cache-control", "no-store");
    return renderPairing(hub().qr(id), format);
  });

  app.get("/messaging/channels/:id/groups", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const groups = await hub().groups(id);
    return { groups };
  });

  app.get("/messaging/channels/:id/members", { preHandler: requireAdmin() }, async (request) => {
    const { id } = validate(channelParams, request.params, "params");
    const members = await hub().members(id);
    return { members };
  });

  for (const action of /** @type {const} */ (["connect", "disconnect", "logout"])) {
    app.post(`/messaging/channels/:id/${action}`, { preHandler: requireAdmin() }, async (request) => {
      const { id } = validate(channelParams, request.params, "params");
      const result = await hub()[action](id);
      await audit(services, request, `messaging.channel.${action}`, id);
      return result;
    });
  }

  app.post("/messaging/notify", { preHandler: requireRole("orchestrator") }, async (request, reply) => {
    const queued = await enqueueNotification(services, /** @type {any} */ (request.body ?? {}), {
      now: ctx.clock.now(),
    });
    await audit(services, request, "messaging.notify", queued.id);
    reply.status(202);
    return queued;
  });

  app.get("/messaging/brief", { preHandler: requireRead() }, async () => {
    const instance = await services.settings.get("instance");
    const text = await buildBrief(services, { now: ctx.clock.now(), timezone: instance.timezone });
    return { text };
  });

  app.post("/messaging/brief", { preHandler: requireAdmin() }, async (request, reply) => {
    const instance = await services.settings.get("instance");
    const now = ctx.clock.now();
    const text = await buildBrief(services, { now, timezone: instance.timezone });
    const queued = await enqueueInternal(services, { kind: "brief", text }, now);
    await audit(services, request, "messaging.brief", queued.id);
    reply.status(202);
    return { ...queued, text };
  });

  app.get("/messaging/platforms", { preHandler: requireRead() }, async () => ({
    platforms: PLATFORMS.map((platform) => ({
      platform,
      secrets: PLATFORM_SPECS[platform].secrets,
      groupHint: PLATFORM_SPECS[platform].groupHint,
      pairing: platform === "whatsapp",
    })),
  }));
}
