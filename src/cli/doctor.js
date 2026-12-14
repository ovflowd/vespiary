import { constants } from "node:fs";
import { access, statfs, stat } from "node:fs/promises";
import { isIP } from "node:net";

import { loadBootstrapConfig } from "../config/bootstrap.js";
import { isVespiaryError } from "../core/errors.js";
import { isNotFound } from "../core/fs.js";
import { createLogger } from "../core/logger.js";
import { runCommand } from "../core/process.js";
import { VERSION } from "../core/version.js";
import { openStore, pingStore } from "../store/index.js";
import { AGENTS } from "./installers.js";
import { which } from "./system.js";

/** @import { Client } from './client.js' */
/** @import { BootstrapConfig } from '../config/bootstrap.js' */

const MIN_NODE = [24, 12];
const GIB = 1024 ** 3;

/**
 * @typedef {object} Check
 * @property {string} id
 * @property {string} label
 * @property {'ok' | 'warn' | 'fail' | 'skip'} status
 * @property {string} detail
 * @property {Record<string, unknown>} [data]
 */

/**
 * @typedef {object} DetectResult
 * @property {boolean} installed
 * @property {string} [version]
 * @property {boolean} [authenticated]
 * @property {string} [detail]
 */

/**
 * @param {string} version  e.g. 24.12.0
 */
export function nodeVersionOk(version) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return (
    major > /** @type {number} */ (MIN_NODE[0]) ||
    (major === MIN_NODE[0] && minor >= /** @type {number} */ (MIN_NODE[1]))
  );
}

/**
 * Same suffix rule browsers apply: the relying party id is the origin's host or a parent domain of it.
 * @param {string} rpId
 * @param {string} host
 */
function rpIdMatches(rpId, host) {
  return host === rpId || host.endsWith(`.${rpId}`);
}

/**
 * WebAuthn only works from a secure context (HTTPS, or http://localhost) and with an rpId that is a domain covering
 * every origin. Returns problems as warn/fail checks.
 * @param {{ dashboard: { rpId: string | null, origins: string[] }, instance: { publicUrl: string | null } }} settings
 * @param {{ host: string, port: number }} listen
 * @returns {Check}
 */
export function webauthnCheck(settings, listen) {
  const { rpId, origins } = settings.dashboard;
  /** @type {string[]} */
  const failures = [];
  /** @type {string[]} */
  const warnings = [];
  if (rpId && isIP(rpId)) failures.push(`dashboard.rpId ${rpId} is an IP address; passkeys need a domain name`);
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.protocol === "http:" && url.hostname !== "localhost") {
      failures.push(`${origin} is plain http: browsers only allow passkeys on HTTPS or http://localhost`);
    }
    if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
      failures.push(`${origin} uses an IP address; passkeys need a domain`);
    }
    if (rpId && !rpIdMatches(rpId, url.hostname)) failures.push(`dashboard.rpId ${rpId} does not cover ${origin}`);
  }
  const publicUrl = settings.instance.publicUrl;
  if (publicUrl && origins.length > 0 && !origins.includes(new URL(publicUrl).origin)) {
    warnings.push(`instance.publicUrl ${publicUrl} is not in dashboard.origins`);
  }
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(listen.host);
  if (origins.length === 0 && !loopback) {
    warnings.push(
      `listening on ${listen.host} with no dashboard.origins: put HTTPS in front and set them (vespiary config add dashboard.origins https://...)`,
    );
  }
  if (failures.length) return { id: "webauthn", label: "passkey origins", status: "fail", detail: failures.join("; ") };
  if (warnings.length) return { id: "webauthn", label: "passkey origins", status: "warn", detail: warnings.join("; ") };
  const where = origins.length ? origins.join(", ") : `http://localhost:${listen.port} (SSH tunnel or a local browser)`;
  return { id: "webauthn", label: "passkey origins", status: "ok", detail: where };
}

/**
 * Runs every check. Never throws: each failure becomes a `fail` check.
 * @param {{ env: NodeJS.ProcessEnv, home?: string, configFile?: string, client: () => Promise<Client> }} options
 * @returns {Promise<Check[]>}
 */
export async function runDoctor(options) {
  const { env } = options;
  /** @type {Check[]} */
  const checks = [];
  const node = process.versions.node;
  checks.push({
    id: "node",
    label: "Node.js",
    status: nodeVersionOk(node) ? "ok" : "fail",
    detail: nodeVersionOk(node) ? `v${node}` : `v${node}; Vespiary needs >= ${MIN_NODE.join(".")}`,
  });

  for (const [id, binary, args, required] of /** @type {const} */ ([
    ["git", "git", ["--version"], true],
    ["tmux", "tmux", ["-V"], false],
  ])) {
    const path = await which(binary, env);
    let version = null;
    if (path) {
      const result = await runCommand(path, [...args], { env });
      if (result.code === 0) version = result.stdout.trim();
    }
    checks.push({
      id,
      label: binary,
      status: version ? "ok" : required ? "fail" : "warn",
      detail:
        version ??
        (required ? `${binary} not found on PATH` : `${binary} not found: the orchestrator can only run headless`),
    });
  }

  /** @type {BootstrapConfig | null} */
  let config = null;
  try {
    config = await loadBootstrapConfig({ env, home: options.home, configFile: options.configFile });
    checks.push({
      id: "config",
      label: "config",
      status: config.configFileFound ? "ok" : "warn",
      detail: config.configFileFound
        ? config.configFile
        : `${config.configFile} not found (defaults apply); run vespiary init`,
    });
  } catch (error) {
    checks.push({ id: "config", label: "config", status: "fail", detail: /** @type {Error} */ (error).message });
  }

  if (config) {
    const permissions = await permissionsCheck(config);
    const disk = await diskCheck(config.home);
    checks.push(permissions, disk);
  }

  /** @type {any} */
  let settings = null;
  /** @type {any} */
  let status = null;
  /** @type {{ channels: any[] | null, accounts: any[], executor: any }} */
  const runtime = { channels: null, accounts: [], executor: null };
  let daemonUp = false;
  try {
    const client = await options.client();
    const healthy = await client.healthy();
    status = await client.get("/status");
    daemonUp = healthy;
    const versionNote = status.node?.version && status.node.version !== VERSION ? ` (CLI is ${VERSION})` : "";
    checks.push({
      id: "daemon",
      label: "daemon",
      status: versionNote ? "warn" : "ok",
      detail: `${client.describe()}: v${status.node?.version}${versionNote}, ${status.node?.leader ? "leader" : "follower"}, orchestrator ${status.orchestrator?.state}`,
    });
    const body = await client.get("/settings");
    settings = Object.fromEntries(
      Object.entries(body.sections).map(([name, entry]) => [name, /** @type {any} */ (entry).value]),
    );
    const accounts = await client.get("/accounts");
    runtime.accounts = accounts.accounts;
    runtime.channels = await optional(client.get("/messaging/channels"), (channels) => channels.channels);
    runtime.executor = await optional(client.get("/executor"), (executor) => executor);
    const ready = await client.send("GET", "/readyz");
    await ready.body?.cancel();
    checks.push({
      id: "store",
      label: "store",
      status: ready.ok ? "ok" : "fail",
      detail: ready.ok
        ? `${config?.store.driver ?? "store"} answers through the daemon`
        : `daemon reports the store unavailable (${ready.status})`,
    });
  } catch (error) {
    // Nothing runs jobs or answers chat without the daemon, so an unreachable one is a failure, not a hint.
    checks.push({ id: "daemon", label: "daemon", status: "fail", detail: /** @type {Error} */ (error).message });
    if (config) {
      const store = await directStoreCheck(config);
      checks.push(store);
    }
  }

  const { listProviders } = await import("../providers/index.js");
  const providers = settings?.providers ?? {};
  const roles = settings ? providerRoles(settings) : new Map();
  for (const adapter of listProviders()) {
    const providerSettings = providers[adapter.id] ?? {};
    const usedAs = roles.get(adapter.id) ?? [];
    if (providerSettings.enabled === false) {
      checks.push({
        id: `agent:${adapter.id}`,
        label: adapter.id,
        status: usedAs.length ? "fail" : "skip",
        detail: usedAs.length ? `disabled in settings, but the ${usedAs.join(" and ")} use it` : "disabled in settings",
      });
      continue;
    }
    try {
      const result = await adapter.detect({
        settings: providerSettings,
        allProviders: providers,
        env: { ...env, ...providerSettings.env },
      });
      checks.push(agentCheck(adapter.id, result, usedAs));
    } catch (error) {
      checks.push({
        id: `agent:${adapter.id}`,
        label: adapter.id,
        status: usedAs.length ? "fail" : "warn",
        detail: `detect failed: ${/** @type {Error} */ (error).message}`,
      });
    }
  }
  if (status && settings) checks.push(...runtimeChecks(status, settings, runtime));

  if (settings && config) checks.push(webauthnCheck(settings, config.listen));
  else {
    checks.push({
      id: "webauthn",
      label: "passkey origins",
      status: "skip",
      detail: daemonUp ? "settings unavailable" : "needs the daemon",
    });
  }
  return checks;
}

/**
 * A daemon route that a module may not mount (404): null instead of an error.
 * @template T
 * @param {Promise<any>} request
 * @param {(body: any) => T} pick
 * @returns {Promise<T | null>}
 */
async function optional(request, pick) {
  try {
    const body = await request;
    return pick(body);
  } catch (error) {
    if (isVespiaryError(error) && error.code === "E_NOT_FOUND") return null;
    throw error;
  }
}

/**
 * Which roles each provider fills: the orchestrator (when enabled), the swarm and the reviewer.
 * @param {any} settings
 * @returns {Map<string, string[]>}
 */
export function providerRoles(settings) {
  /** @type {Map<string, string[]>} */
  const roles = new Map();
  /** @param {string | null | undefined} provider @param {string} role */
  const add = (provider, role) => {
    if (provider) roles.set(provider, [...(roles.get(provider) ?? []), role]);
  };
  if (settings.orchestrator?.enabled !== false) add(settings.orchestrator?.provider, "orchestrator");
  add(settings.swarm?.provider, "swarm");
  if (settings.swarm?.review?.enabled !== false) add(settings.swarm?.review?.provider, "reviewer");
  return roles;
}

/**
 * @param {string} id
 * @param {DetectResult} result
 * @param {string[]} [usedAs]   roles the settings give this provider; a missing one then fails
 * @returns {Check}
 */
export function agentCheck(id, result, usedAs = []) {
  const role = usedAs.length ? `, the ${usedAs.join(" and ")} provider` : "";
  if (!result.installed) {
    const hint = id in AGENTS ? `vespiary install agents ${id}` : (result.detail ?? "not configured");
    return {
      id: `agent:${id}`,
      label: id,
      status: usedAs.length ? "fail" : "skip",
      detail: `not installed${role} (${hint})`,
      data: { ...result },
    };
  }
  const auth = result.authenticated === undefined ? "" : result.authenticated ? ", authenticated" : ", not logged in";
  return {
    id: `agent:${id}`,
    label: id,
    status: result.authenticated === false ? "warn" : "ok",
    detail: `${result.version ?? "installed"}${auth}${role}${result.detail ? ` (${result.detail})` : ""}`,
    data: { ...result },
  };
}

/**
 * State the daemon reports that keeps work from happening: a failed orchestrator, a paused swarm, chat channels and
 * accounts in error.
 * @param {any} status   GET /status
 * @param {any} settings
 * @param {{ channels: any[] | null, accounts: any[], executor: any }} runtime
 * @returns {Check[]}
 */
export function runtimeChecks(status, settings, runtime) {
  /** @type {Check[]} */
  const checks = [];
  if (runtime.executor?.running) {
    const { ready, notReady, launcher } = runtime.executor;
    checks.push({
      id: "executor",
      label: "executor",
      status: ready ? "ok" : "fail",
      detail: ready
        ? `ready${launcher ? `, jobs start ${launcher}` : ""}`
        : `not ready, no jobs are leased: ${notReady ?? "still starting"}`,
    });
  }
  const orchestrator = status.orchestrator ?? {};
  if (settings.orchestrator?.enabled === false) {
    checks.push({ id: "orchestrator", label: "orchestrator", status: "skip", detail: "disabled in settings" });
  } else if (orchestrator.state === "failed") {
    checks.push({
      id: "orchestrator",
      label: "orchestrator",
      status: "fail",
      detail: `failed${orchestrator.error ? `: ${orchestrator.error}` : ""} (vespiary orchestrator restart)`,
    });
  } else {
    checks.push({
      id: "orchestrator",
      label: "orchestrator",
      status: orchestrator.state === "stopped" ? "warn" : "ok",
      detail: `${orchestrator.state ?? "unknown"}${orchestrator.reason ? ` (${orchestrator.reason})` : ""}`,
    });
  }
  const maxJobs = settings.swarm?.maxConcurrentJobs;
  checks.push({
    id: "swarm",
    label: "swarm",
    status: maxJobs === 0 ? "warn" : "ok",
    detail: maxJobs === 0 ? "paused: max jobs is 0 (vespiary swarm max-jobs <n>)" : `up to ${maxJobs} jobs at a time`,
  });
  if (runtime.channels) {
    const broken = runtime.channels.filter((channel) => channel.enabled && channel.status === "error");
    checks.push({
      id: "messaging",
      label: "chat channels",
      status: broken.length ? "warn" : runtime.channels.length ? "ok" : "skip",
      detail: broken.length
        ? broken.map((channel) => `${channel.id} in error${channel.detail ? `: ${channel.detail}` : ""}`).join("; ")
        : runtime.channels.length
          ? `${runtime.channels.length} configured`
          : "none configured",
    });
  }
  const failing = runtime.accounts.filter((account) => account.enabled && account.lastError);
  checks.push({
    id: "accounts",
    label: "accounts",
    status: failing.length ? "warn" : runtime.accounts.length ? "ok" : "skip",
    detail: failing.length
      ? failing.map((account) => `${account.provider}/${account.label}: ${account.lastError}`).join("; ")
      : runtime.accounts.length
        ? `${runtime.accounts.length} configured`
        : "none: agents use their own CLI login",
  });
  return checks;
}

/**
 * @param {BootstrapConfig} config
 * @returns {Promise<Check>}
 */
async function permissionsCheck(config) {
  /** @type {string[]} */
  const problems = [];
  // With executor.agentUser, the agent user's group passes through the home (0710) to reach job directories.
  const homeMode = config.executor.agentUser ? 0o710 : 0o700;
  /** @type {[string, number][]} */
  const expected = [[config.home, homeMode]];
  if ("file" in config.masterKey) expected.push([config.masterKey.file, 0o600]);
  for (const [path, mode] of expected) {
    try {
      const info = await stat(path);
      const loose = info.mode & 0o077 & ~mode;
      let accepted = loose === 0;
      if (loose === 0o040) accepted = await readOnlyMount(path);
      if (!accepted) {
        problems.push(`${path} is ${(info.mode & 0o777).toString(8)} (want ${mode.toString(8)})`);
      }
    } catch (error) {
      if (!isNotFound(error)) problems.push(`${path}: ${/** @type {Error} */ (error).message}`);
      else problems.push(`${path} does not exist (run vespiary init)`);
    }
  }
  return {
    id: "permissions",
    label: "permissions",
    status: problems.length ? "warn" : "ok",
    detail: problems.length ? problems.join("; ") : `home ${homeMode.toString(8)}, master key 0600`,
  };
}

/**
 * Kubernetes mounts secrets read-only and owned by root, so the pod's user reads them through fsGroup: group read is
 * the tightest mode that works there, and nobody can loosen it from inside the pod.
 * @param {string} path
 */
async function readOnlyMount(path) {
  try {
    await access(path, constants.W_OK);
    return false;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EROFS";
  }
}

/**
 * @param {string} home
 * @returns {Promise<Check>}
 */
async function diskCheck(home) {
  try {
    const info = await statfs(home);
    const free = Number(info.bavail) * Number(info.bsize);
    const text = `${(free / GIB).toFixed(1)} GiB free under ${home}`;
    return {
      id: "disk",
      label: "disk",
      status: free < GIB ? "fail" : free < 5 * GIB ? "warn" : "ok",
      detail: text,
      data: { free },
    };
  } catch (error) {
    return { id: "disk", label: "disk", status: "warn", detail: /** @type {Error} */ (error).message };
  }
}

/**
 * Store check without a daemon: opens it (sqlite only if the file exists, so doctor never creates one).
 * @param {BootstrapConfig} config
 * @returns {Promise<Check>}
 */
async function directStoreCheck(config) {
  if (config.store.driver === "sqlite") {
    try {
      await stat(config.store.url);
    } catch {
      return {
        id: "store",
        label: "store",
        status: "warn",
        detail: `${config.store.url} does not exist yet (run vespiary init)`,
      };
    }
  }
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    log: createLogger({ level: "silent" }),
  });
  try {
    await pingStore(store);
    return { id: "store", label: "store", status: "ok", detail: `${config.store.driver} reachable` };
  } catch (error) {
    return { id: "store", label: "store", status: "fail", detail: /** @type {Error} */ (error).message };
  } finally {
    await store.close().catch(() => {});
  }
}
