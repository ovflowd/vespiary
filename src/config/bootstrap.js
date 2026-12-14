import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

import { VespiaryError } from "../core/errors.js";
import { isNotFound, writeFileAtomic } from "../core/fs.js";
import { resolveHome } from "../core/paths.js";
import { STORE_DRIVERS } from "../store/types.js";

const LOG_LEVELS = /** @type {const} */ (["fatal", "error", "warn", "info", "debug", "trace", "silent"]);

const seedSchema = z
  .strictObject({
    settings: z.record(z.string(), z.unknown()).default({}),
    projects: z.array(z.record(z.string(), z.unknown())).default([]),
    people: z.array(z.record(z.string(), z.unknown())).default([]),
    accounts: z.array(z.record(z.string(), z.unknown())).default([]),
  })
  .prefault({});

export const bootstrapFileSchema = z.strictObject({
  home: z.string().min(1).optional(),
  listen: z
    .strictObject({
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(0).max(65_535).default(7700),
      trustProxy: z.union([z.boolean(), z.string(), z.array(z.string())]).default(false),
    })
    .prefault({}),
  socket: z.string().min(1).optional(),
  logLevel: z.enum(LOG_LEVELS).default("info"),
  store: z
    .strictObject({
      driver: z.enum(STORE_DRIVERS).optional(),
      url: z.string().min(1).nullable().default(null),
    })
    .prefault({}),
  cluster: z
    .strictObject({
      mode: z.enum(["standalone", "member", "satellite"]).default("standalone"),
      nodeName: z.string().min(1).max(64).optional(),
      primaryUrl: z
        .url({ protocol: /^https?$/ })
        .nullable()
        .default(null),
      nodeToken: z.string().min(1).nullable().default(null),
      labels: z.array(z.string().min(1)).default([]),
      capacity: z.number().int().min(0).nullable().default(null),
    })
    .prefault({}),
  executor: z
    .strictObject({
      // Jobs run as this user through the agent launcher socket (deploy/systemd/vespiary-agent.socket), so they cannot
      // read master.key, the database or the admin socket. Only here, never a runtime setting: an admin token must not
      // be able to point it at root.
      agentUser: z
        .string()
        .regex(/^[a-z_][a-z0-9_-]*\$?$/i)
        .max(32)
        .nullable()
        .default(null),
      agentSocket: z.string().min(1).default("/run/vespiary-agent/launch.sock"),
    })
    .prefault({}),
  masterKey: z
    .union([
      z.strictObject({ file: z.string().min(1) }),
      z.strictObject({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
    ])
    .optional(),
  seed: seedSchema,
});

/**
 * @typedef {object} BootstrapConfig
 * @property {string} home
 * @property {string} configFile
 * @property {boolean} configFileFound
 * @property {{ host: string, port: number, trustProxy: boolean | string | string[] }} listen
 * @property {string} socket
 * @property {typeof LOG_LEVELS[number]} logLevel
 * @property {{ driver: 'sqlite' | 'postgres', url: string }} store   sqlite: url is the database file path
 * @property {{ mode: 'standalone' | 'member' | 'satellite', nodeName: string, primaryUrl: string | null,
 *   nodeToken: string | null, labels: string[], capacity: number | null }} cluster
 * @property {{ agentUser: string | null, agentSocket: string }} executor
 * @property {{ file: string } | { env: string }} masterKey
 * @property {{ settings: Record<string, unknown>, projects: Record<string, unknown>[],
 *   people: Record<string, unknown>[], accounts: Record<string, unknown>[] }} seed
 */

/**
 * Resolves `env:NAME` and `file:/path` indirections (used for secrets in config.yaml and seed data); any other string
 * is returned unchanged.
 * @param {string} value
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>}
 */
export async function resolveValueRef(value, env = process.env) {
  if (value.startsWith("env:")) {
    const name = value.slice(4);
    const resolved = env[name];
    if (resolved === undefined || resolved === "") {
      throw new VespiaryError("E_INVALID", `environment variable ${name} is not set`);
    }
    return resolved;
  }
  if (value.startsWith("file:")) {
    const path = value.slice(5);
    try {
      const text = await readFile(path, "utf8");
      return text.replace(/\r?\n$/, "");
    } catch (error) {
      throw new VespiaryError("E_INVALID", `cannot read ${path}`, { cause: error });
    }
  }
  return value;
}

/**
 * @param {Record<string, unknown>} raw
 * @param {NodeJS.ProcessEnv} env
 */
function applyEnvOverrides(raw, env) {
  /** @type {any} */
  const config = structuredClone(raw);
  config.listen ??= {};
  config.store ??= {};
  config.cluster ??= {};
  if (env.VESPIARY_HOME) config.home = env.VESPIARY_HOME;
  if (env.VESPIARY_LISTEN) {
    const match = /^(.*):(\d+)$/.exec(env.VESPIARY_LISTEN);
    if (!match) throw new VespiaryError("E_INVALID", "VESPIARY_LISTEN must be host:port");
    config.listen.host = match[1]?.replace(/^\[(.*)\]$/, "$1");
    config.listen.port = Number(match[2]);
  }
  if (env.VESPIARY_LISTEN_HOST) config.listen.host = env.VESPIARY_LISTEN_HOST;
  if (env.VESPIARY_LISTEN_PORT) config.listen.port = toInteger("VESPIARY_LISTEN_PORT", env.VESPIARY_LISTEN_PORT);
  if (env.VESPIARY_TRUST_PROXY) {
    const value = env.VESPIARY_TRUST_PROXY;
    config.listen.trustProxy = value === "true" ? true : value === "false" ? false : value;
  }
  if (env.VESPIARY_SOCKET) config.socket = env.VESPIARY_SOCKET;
  if (env.VESPIARY_LOG_LEVEL) config.logLevel = env.VESPIARY_LOG_LEVEL;
  if (env.VESPIARY_STORE_DRIVER) config.store.driver = env.VESPIARY_STORE_DRIVER;
  if (env.VESPIARY_STORE_URL) config.store.url = env.VESPIARY_STORE_URL;
  if (env.VESPIARY_CLUSTER_MODE) config.cluster.mode = env.VESPIARY_CLUSTER_MODE;
  if (env.VESPIARY_NODE_NAME) config.cluster.nodeName = env.VESPIARY_NODE_NAME;
  if (env.VESPIARY_PRIMARY_URL) config.cluster.primaryUrl = env.VESPIARY_PRIMARY_URL;
  if (env.VESPIARY_NODE_TOKEN) config.cluster.nodeToken = env.VESPIARY_NODE_TOKEN;
  if (env.VESPIARY_NODE_LABELS !== undefined) {
    config.cluster.labels = env.VESPIARY_NODE_LABELS.split(",")
      .map((label) => label.trim())
      .filter(Boolean);
  }
  if (env.VESPIARY_NODE_CAPACITY) {
    config.cluster.capacity = toInteger("VESPIARY_NODE_CAPACITY", env.VESPIARY_NODE_CAPACITY);
  }
  if (env.VESPIARY_AGENT_USER !== undefined || env.VESPIARY_AGENT_SOCKET) {
    config.executor ??= {};
    if (env.VESPIARY_AGENT_USER !== undefined) config.executor.agentUser = env.VESPIARY_AGENT_USER || null;
    if (env.VESPIARY_AGENT_SOCKET) config.executor.agentSocket = env.VESPIARY_AGENT_SOCKET;
  }
  if (env.VESPIARY_MASTER_KEY) config.masterKey = { env: "VESPIARY_MASTER_KEY" };
  else if (env.VESPIARY_MASTER_KEY_FILE) config.masterKey = { file: env.VESPIARY_MASTER_KEY_FILE };
  return config;
}

/**
 * @param {string} name
 * @param {string} value
 */
function toInteger(name, value) {
  if (!/^\d+$/.test(value)) throw new VespiaryError("E_INVALID", `${name} must be a non-negative integer`);
  return Number(value);
}

/**
 * Loads `config.yaml` (from `VESPIARY_CONFIG`, `options.configFile`, or `$VESPIARY_HOME/config.yaml`), applies
 * `VESPIARY_*` overrides, validates, and fills defaults. A missing file is fine: everything has a default.
 * @param {{ env?: NodeJS.ProcessEnv, configFile?: string, home?: string }} [options]
 * @returns {Promise<BootstrapConfig>}
 */
export async function loadBootstrapConfig(options = {}) {
  const env = options.env ?? process.env;
  const initialHome = options.home ? resolve(options.home) : resolveHome(env);
  const configFile = resolve(options.configFile ?? env.VESPIARY_CONFIG ?? join(initialHome, "config.yaml"));

  /** @type {Record<string, unknown>} */
  let raw = {};
  let configFileFound = false;
  try {
    const text = await readFile(configFile, "utf8");
    configFileFound = true;
    const parsed = parseYaml(text);
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new VespiaryError("E_INVALID", `${configFile}: top level must be a mapping`);
      }
      raw = /** @type {Record<string, unknown>} */ (parsed);
    }
  } catch (error) {
    if (!isNotFound(error)) {
      if (error instanceof VespiaryError) throw error;
      throw new VespiaryError("E_INVALID", `cannot read ${configFile}: ${/** @type {Error} */ (error).message}`, {
        cause: error,
      });
    }
  }

  const withEnv = applyEnvOverrides(raw, env);
  if (options.home) withEnv.home = options.home;
  const result = bootstrapFileSchema.safeParse(withEnv);
  if (!result.success) {
    throw new VespiaryError("E_INVALID", `invalid bootstrap config (${configFile}): ${z.prettifyError(result.error)}`, {
      details: result.error.issues,
    });
  }
  const file = result.data;
  const home = resolve(file.home ?? initialHome);
  /** @param {string} path */
  const inHome = (path) => (isAbsolute(path) ? path : resolve(home, path));

  let storeUrlRaw = file.store.url;
  if (storeUrlRaw !== null) storeUrlRaw = await resolveValueRef(storeUrlRaw, env);
  let nodeToken = file.cluster.nodeToken;
  if (nodeToken !== null) nodeToken = await resolveValueRef(nodeToken, env);
  const driver = file.store.driver ?? (storeUrlRaw && /^postgres(ql)?:\/\//.test(storeUrlRaw) ? "postgres" : "sqlite");
  if (driver === "postgres" && !storeUrlRaw) {
    throw new VespiaryError("E_INVALID", "store.driver postgres needs store.url (postgres://...)");
  }
  const storeUrl = driver === "sqlite" ? inHome(storeUrlRaw ?? "vespiary.db") : /** @type {string} */ (storeUrlRaw);
  if (file.cluster.mode === "member" && driver !== "postgres") {
    throw new VespiaryError("E_INVALID", "cluster.mode member needs a shared postgres store");
  }
  if (file.cluster.mode === "satellite" && (!file.cluster.primaryUrl || !file.cluster.nodeToken)) {
    throw new VespiaryError("E_INVALID", "cluster.mode satellite needs cluster.primaryUrl and cluster.nodeToken");
  }

  return {
    home,
    configFile,
    configFileFound,
    listen: file.listen,
    socket: inHome(file.socket ?? join("run", "vespiary.sock")),
    logLevel: file.logLevel,
    store: { driver, url: storeUrl },
    cluster: {
      ...file.cluster,
      nodeName: file.cluster.nodeName ?? hostname(),
      nodeToken,
    },
    executor: file.executor,
    masterKey: file.masterKey
      ? "file" in file.masterKey
        ? { file: inHome(file.masterKey.file) }
        : file.masterKey
      : { file: join(home, "master.key") },
    seed: file.seed,
  };
}

/**
 * Writes a bootstrap config file (0600, atomic). `config` is the file shape (`bootstrapFileSchema` input).
 * @param {string} path
 * @param {z.input<typeof bootstrapFileSchema>} config
 */
export async function writeBootstrapConfig(path, config) {
  const result = bootstrapFileSchema.safeParse(config);
  if (!result.success) {
    throw new VespiaryError("E_INVALID", `invalid bootstrap config: ${z.prettifyError(result.error)}`, {
      details: result.error.issues,
    });
  }
  await writeFileAtomic(path, stringifyYaml(config), { mode: 0o600 });
}
