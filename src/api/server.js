import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";

import fastifyCookie from "@fastify/cookie";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import Fastify, { LogController } from "fastify";
import { ZodError } from "zod";

import { ERROR_STATUS, isVespiaryError, VespiaryError } from "../core/errors.js";
import { formatHost, socketAnswers } from "../core/net.js";
import { assertSameOrigin, resolveAuth } from "./auth/guard.js";
import { registerCoreRoutes } from "./routes/index.js";

/** @import { FastifyInstance, FastifyError } from 'fastify' */
/** @import { ModuleContext, Module } from '../modules.js' */
/** @import { SseStream } from './sse.js' */

const BODY_LIMIT = 1024 * 1024;

/** @type {Record<number, import('../core/errors.js').ErrorCode>} */
const STATUS_CODES = {
  400: "E_INVALID",
  401: "E_UNAUTHENTICATED",
  403: "E_FORBIDDEN",
  404: "E_NOT_FOUND",
  405: "E_INVALID",
  406: "E_INVALID",
  409: "E_CONFLICT",
  413: "E_INVALID",
  415: "E_INVALID",
  429: "E_RATE_LIMITED",
  503: "E_UNAVAILABLE",
};

/**
 * @typedef {object} ApiServer
 * @property {FastifyInstance} app
 * @property {() => Promise<{ url: string, socket: string }>} listen
 * @property {() => Promise<void>} close
 * @property {Set<SseStream>} streams
 */

/**
 * @param {unknown} error
 * @returns {{ status: number, body: { error: { code: string, message: string, details?: unknown } } }}
 */
export function toErrorResponse(error) {
  if (isVespiaryError(error)) return { status: error.status, body: { error: error.toJSON() } };
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: { error: { code: "E_INVALID", message: "invalid request", details: error.issues } },
    };
  }
  const fastifyError = /** @type {FastifyError} */ (error);
  const status = Number(fastifyError?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return {
      status,
      body: { error: { code: STATUS_CODES[status] ?? "E_INVALID", message: fastifyError.message || "bad request" } },
    };
  }
  return { status: 500, body: { error: { code: "E_INTERNAL", message: "internal error" } } };
}

/**
 * Removes a stale socket file left by a crashed daemon; refuses when a live daemon still answers on it.
 * @param {string} path
 */
async function prepareSocketPath(path) {
  try {
    const stats = await lstat(path);
    if (!stats.isSocket()) throw new VespiaryError("E_CONFLICT", `${path} exists and is not a socket`);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return;
    throw error;
  }
  const alive = await socketAnswers(path);
  if (alive) throw new VespiaryError("E_CONFLICT", `another daemon is listening on ${path}`);
  await unlink(path);
}

/**
 * Builds the Fastify app shared by the TCP listener and the unix socket. Requests arriving over the socket are
 * flagged `isSocket` and get the admin role (that is how the local CLI authenticates).
 * @param {{ ctx: ModuleContext, modules?: Module[] }} options
 * @returns {Promise<ApiServer>}
 */
export async function createApiServer({ ctx, modules = [] }) {
  const { config, services, log } = ctx;
  /** @type {WeakSet<import('node:net').Socket>} */
  const socketConnections = new WeakSet();
  /** @type {Set<SseStream>} */
  const streams = new Set();
  /** @type {import('node:http').RequestListener | undefined} */
  let handler;

  const app = Fastify({
    loggerInstance: /** @type {import('fastify').FastifyBaseLogger} */ (log.child({ component: "http" })),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: BODY_LIMIT,
    trustProxy: config.listen.trustProxy,
    forceCloseConnections: true,
    return503OnClosing: true,
    serverFactory: (requestHandler) => {
      handler = requestHandler;
      return createHttpServer(requestHandler);
    },
  });

  app.decorateRequest("auth", null);
  app.decorateRequest("isSocket", false);

  await app.register(fastifyHelmet, {
    global: true,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: false,
  });
  await app.register(fastifyCookie);
  // Must run before the rate limiter's own onRequest hook, whose allowList reads it.
  app.addHook("onRequest", async (request) => {
    request.isSocket = socketConnections.has(request.raw.socket);
  });
  await app.register(fastifyRateLimit, {
    global: true,
    max: 600,
    timeWindow: "1 minute",
    allowList: (request) => request.isSocket,
    // Socket requests have no IP (and are allow-listed anyway); the default generator would crash on them.
    keyGenerator: (request) => (request.isSocket ? "unix-socket" : request.ip),
  });

  app.addHook("onRequest", async (request) => {
    const auth = await resolveAuth(request, {
      services,
      isSocket: request.isSocket,
      sessionTtlMs: async () => {
        const dashboard = await services.settings.get("dashboard");
        return dashboard.sessionTtlHours * 3_600_000;
      },
    });
    request.auth = auth;
    if (auth?.via === "web") {
      const dashboard = await services.settings.get("dashboard");
      assertSameOrigin(request, dashboard.origins);
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    const entry = {
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      via: request.auth?.via ?? "anonymous",
    };
    if (reply.statusCode >= 500) request.log.warn(entry, "request failed");
    else request.log.debug(entry, "request");
  });

  app.setErrorHandler(async (error, request, reply) => {
    const { status, body } = toErrorResponse(error);
    if (status >= 500) request.log.error({ err: error }, "unhandled error");
    return reply.status(status).send(body);
  });

  app.setNotFoundHandler(async (request, reply) =>
    reply
      .status(404)
      .send({ error: { code: "E_NOT_FOUND", message: `no route for ${request.method} ${request.url.split("?")[0]}` } }),
  );

  app.get("/healthz", async () => ({ ok: true }));
  // Unauthenticated: the store's error (hosts, database and role names) goes to the log, never to the caller.
  app.get("/readyz", async (request, reply) => {
    try {
      await services.health.ping();
      return { ok: true, leader: ctx.isLeader() };
    } catch (error) {
      request.log.warn({ err: error }, "readiness check failed");
      reply.status(ERROR_STATUS.E_UNAVAILABLE);
      return { ok: false, error: "E_UNAVAILABLE" };
    }
  });

  await app.register(
    async (api) => {
      await registerCoreRoutes(api, { ...ctx, streams });
      for (const module of modules) {
        if (module.routes) await module.routes(api, ctx);
      }
    },
    { prefix: "/api/v1" },
  );
  for (const module of modules) {
    if (module.rootRoutes) await module.rootRoutes(app, ctx);
  }

  await app.ready();

  const socketServer = createHttpServer((req, res) => {
    /** @type {import('node:http').RequestListener} */ (handler)(req, res);
  });
  socketServer.on("connection", (socket) => {
    socketConnections.add(socket);
  });

  let listening = false;
  return {
    app,
    streams,
    async listen() {
      try {
        await app.listen({ host: config.listen.host, port: config.listen.port });
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EADDRINUSE") throw error;
        throw new VespiaryError(
          "E_CONFLICT",
          `${formatHost(config.listen.host)}:${config.listen.port} is already in use: stop what listens there or set listen.port`,
          { cause: error },
        );
      }
      await prepareSocketPath(config.socket);
      await new Promise((resolve, reject) => {
        socketServer.once("error", reject);
        socketServer.listen(config.socket, () => {
          socketServer.off("error", reject);
          resolve(undefined);
        });
      });
      await chmod(config.socket, 0o600);
      listening = true;
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : config.listen.port;
      return { url: `http://${formatHost(config.listen.host)}:${port}`, socket: config.socket };
    },
    async close() {
      for (const stream of streams) stream.close();
      if (listening) {
        socketServer.closeAllConnections();
        await new Promise((resolve) => {
          socketServer.close(() => resolve(undefined));
        });
        await unlink(config.socket).catch(() => {});
      }
      await app.close();
    },
  };
}
