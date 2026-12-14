import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

import { prepareJoin } from "../cluster/join.js";
import { bootstrapFileSchema, loadBootstrapConfig, writeBootstrapConfig } from "../config/bootstrap.js";
import { applySeed } from "../config/seed.js";
import { isPlainObject, mergePatch, SETTINGS_SECTIONS } from "../config/settings.js";
import { createClock } from "../core/clock.js";
import { invalid, isVespiaryError } from "../core/errors.js";
import { createEventBus } from "../core/events.js";
import { isNotFound, writeFileAtomic } from "../core/fs.js";
import { createLogger } from "../core/logger.js";
import { formatHost } from "../core/net.js";
import { ensureNodeId } from "../core/node-id.js";
import { createPaths, ensureHomeDirs, resolveHome } from "../core/paths.js";
import { createSecrets, loadMasterKey } from "../core/secrets.js";
import { shellQuote } from "../core/shell.js";
import { socketFetch } from "../core/socket-fetch.js";
import { createServices } from "../services/index.js";
import { migrate, openStore } from "../store/index.js";
import { createApiServices } from "./api-services.js";
import { createClient } from "./client.js";
import { planAgentInstall, runAgentInstall, userNpmPrefix } from "./installers.js";
import { installService } from "./service.js";

/** @import { ApiServices } from './api-services.js' */
/** @import { AgentRequest, InstallResult } from './installers.js' */
/** @import { ServiceResult } from './service.js' */
/** @import { SeedReport } from '../config/seed.js' */

const DAEMON_START_WAIT_MS = 15_000;

export const SERVICE_KINDS = /** @type {const} */ (["none", "systemd-user", "systemd-system"]);

/** The optional `init:` mapping of an init file; everything else in the file is bootstrap config. */
const initSectionSchema = z
  .strictObject({
    nonInteractive: z.boolean().optional(),
    installAgents: z.array(z.string().min(1)).optional(),
    service: z.enum(SERVICE_KINDS).optional(),
    owner: z
      .strictObject({
        name: z.string().min(1),
        identities: z.record(z.string(), z.array(z.string().min(1))).optional(),
      })
      .optional(),
  })
  .default({});

/**
 * @typedef {object} InitFile
 * @property {string} path
 * @property {Record<string, unknown>} bootstrap   raw bootstrap config (validated), without `init`
 * @property {z.output<typeof initSectionSchema>} init
 */

/**
 * @typedef {object} ChannelInput
 * @property {string} id
 * @property {'whatsapp' | 'telegram' | 'discord' | 'slack'} platform
 * @property {Record<string, string>} secrets   plaintext, stored encrypted by the settings service
 * @property {string | null} group
 */

/**
 * @typedef {object} InitInput
 * @property {string} [home]
 * @property {InitFile | null} [file]
 * @property {{ host: string, port: number }} [listen]
 * @property {{ driver: 'sqlite' | 'postgres', url: string | null }} [store]
 * @property {'standalone' | 'member' | 'satellite'} [cluster]
 * @property {string} [nodeName]
 * @property {string[]} [labels]
 * @property {number} [capacity]
 * @property {{ url: string, token: string, insecure?: boolean }} [join]
 * @property {{ provider: string, model: string | null }} [orchestrator]
 * @property {{ provider: string, model: string | null }} [swarm]
 * @property {number} [maxJobs]
 * @property {string} [name]
 * @property {string} [publicUrl]
 * @property {Record<string, unknown>[]} projects
 * @property {Record<string, unknown>[]} people
 * @property {Record<string, unknown>[]} accounts
 * @property {ChannelInput[]} channels
 * @property {AgentRequest[]} installAgents
 * @property {'npm' | 'native'} [agentMethod]
 * @property {typeof SERVICE_KINDS[number]} service
 * @property {boolean} [force]   overwrite existing projects, people, accounts and seeded settings
 */

/**
 * @typedef {object} InitReport
 * @property {string} home
 * @property {string} configFile
 * @property {'created' | 'updated' | 'unchanged'} config
 * @property {{ file: string | null, created: boolean }} masterKey
 * @property {string} nodeId
 * @property {'standalone' | 'member' | 'satellite'} mode
 * @property {'store' | 'daemon' | 'none'} via        how seeding reached the data: directly, or through a running daemon
 * @property {string[]} migrations
 * @property {SeedReport} seeded
 * @property {string[]} settings                        sections changed by flags
 * @property {string[]} channels
 * @property {{ code: string, expiresAt: number } | null} setupCode
 * @property {boolean} setupCompleted
 * @property {string} dashboardUrl
 * @property {InstallResult[]} agents
 * @property {ServiceResult | null} service
 * @property {boolean} daemonRunning
 * @property {string[]} warnings
 * @property {string[]} next
 */

/**
 * Reads and validates an init file (bootstrap config shape plus an optional `init:` mapping).
 * @param {string} path
 * @returns {Promise<InitFile>}
 */
export async function readInitFile(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw invalid(`cannot read ${path}: ${/** @type {Error} */ (error).message}`);
  }
  const parsed = parseYaml(text) ?? {};
  if (!isPlainObject(parsed)) throw invalid(`${path}: top level must be a mapping`);
  const { init, ...bootstrap } = parsed;
  const checked = bootstrapFileSchema.safeParse(bootstrap);
  if (!checked.success) throw invalid(`${path}: ${z.prettifyError(checked.error)}`);
  const initSection = initSectionSchema.safeParse(init);
  if (!initSection.success) throw invalid(`${path}: init: ${z.prettifyError(initSection.error)}`);
  return { path, bootstrap, init: initSection.data };
}

/**
 * @param {string} path
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function readExistingConfig(path) {
  try {
    const text = await readFile(path, "utf8");
    const parsed = parseYaml(text) ?? {};
    if (!isPlainObject(parsed)) throw invalid(`${path}: top level must be a mapping`);
    return parsed;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * config.yaml after init: the existing file, then the init file, then flags (flags win).
 * @param {Record<string, unknown> | null} existing
 * @param {InitInput} input
 * @param {string} home
 */
async function mergedConfig(existing, input, home) {
  /** @type {any} */
  let config = mergePatch(existing ?? {}, input.file?.bootstrap ?? {});
  delete config.home;
  /** @type {any} */
  const overrides = {};
  if (input.listen) overrides.listen = input.listen;
  if (input.store) overrides.store = input.store;
  if (input.cluster || input.nodeName || input.labels || input.capacity !== undefined) {
    overrides.cluster = {
      ...(input.cluster ? { mode: input.cluster } : {}),
      ...(input.nodeName ? { nodeName: input.nodeName } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.capacity === undefined ? {} : { capacity: input.capacity }),
    };
  }
  if (input.join) {
    const tokenFile = join(home, "node-token");
    await writeFileAtomic(tokenFile, `${input.join.token}\n`, { mode: 0o600 });
    overrides.cluster = {
      ...overrides.cluster,
      mode: "satellite",
      primaryUrl: input.join.url,
      nodeToken: `file:${tokenFile}`,
    };
  }
  config = mergePatch(config, overrides);
  return config;
}

/**
 * Writes config.yaml only once the merged result loads (schema and cross-field rules), so a rejected flag combination
 * is never persisted and merged back into every later run.
 * @param {string} configFile
 * @param {Record<string, unknown>} config
 * @param {{ env: NodeJS.ProcessEnv, home: string }} options
 */
async function writeCheckedConfig(configFile, config, { env, home }) {
  const staged = join(dirname(configFile), `.${basename(configFile)}.init`);
  try {
    await writeBootstrapConfig(staged, config);
    await loadBootstrapConfig({ env, configFile: staged, home });
  } finally {
    await rm(staged, { force: true });
  }
  await writeBootstrapConfig(configFile, config);
}

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 */
export function initConfigFile(home, env) {
  return resolve(env.VESPIARY_CONFIG ?? join(home, "config.yaml"));
}

/**
 * The prefix that points a printed `vespiary ...` command at this home when it is not the default one.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 */
export function homePrefix(home, env) {
  return resolve(resolveHome({ ...env, VESPIARY_HOME: undefined })) === home
    ? ""
    : `VESPIARY_HOME=${shellQuote(home)} `;
}

/**
 * @param {{ host: string, port: number }} listen
 * @param {string | undefined} publicUrl
 */
export function dashboardUrl(listen, publicUrl) {
  if (publicUrl) return publicUrl.endsWith("/") ? publicUrl : `${publicUrl}/`;
  const loopback = ["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"].includes(listen.host);
  // WebAuthn accepts `localhost` as a secure context but never an IP address as the relying party id.
  const host = loopback ? "localhost" : formatHost(listen.host);
  return `http://${host}:${listen.port}/`;
}

/**
 * A fresh setup code, or `{ completed: true }` once the first passkey exists (the daemon answers 409 then).
 * @param {import('./client.js').Client} client
 * @returns {Promise<{ completed: true } | { completed: false, code: string, expiresAt: number }>}
 */
export async function requestSetupCode(client) {
  try {
    const created = await client.post("/auth/setup-code");
    return { completed: false, code: created.code, expiresAt: created.expiresAt };
  } catch (error) {
    if (isVespiaryError(error) && error.code === "E_CONFLICT") return { completed: true };
    throw error;
  }
}

/**
 * @param {string} socket
 */
async function daemonAnswers(socket) {
  try {
    const response = await socketFetch(socket, "/healthz", { signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * @param {string} socket
 * @param {number} timeoutMs
 */
async function waitForDaemon(socket, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answers = await daemonAnswers(socket);
    if (answers || Date.now() > deadline) return answers;
    await sleep(500);
  }
}

/**
 * Settings the flags ask for, as merge patches per section. A section someone already configured is kept unless
 * `force`, like seeds: init runs again on every container or VM start, and must not undo later changes. Channels are
 * added when their id is new (or replaced with `force`), so other channels and stored secret refs survive.
 * @param {ApiServices} services
 * @param {InitInput} input
 * @param {Set<string>} fresh   sections nobody had written before this run
 * @returns {Promise<{ changed: string[], kept: string[] }>}
 */
async function applySettingFlags(services, input, fresh) {
  /** @type {Record<string, Record<string, unknown>>} */
  const patches = {};
  if (input.orchestrator) {
    patches.orchestrator = { provider: input.orchestrator.provider, model: input.orchestrator.model };
  }
  if (input.swarm || input.maxJobs !== undefined) {
    patches.swarm = {
      ...(input.swarm ? { provider: input.swarm.provider, model: input.swarm.model } : {}),
      ...(input.maxJobs === undefined ? {} : { maxConcurrentJobs: input.maxJobs }),
    };
  }
  if (input.name || input.publicUrl) {
    patches.instance = {
      ...(input.name ? { name: input.name } : {}),
      ...(input.publicUrl ? { publicUrl: input.publicUrl } : {}),
    };
  }
  if (input.publicUrl) {
    const url = new URL(input.publicUrl);
    const dashboard = await services.settings.get("dashboard");
    patches.dashboard = {
      origins: [...new Set([...dashboard.origins, url.origin])],
      ...(dashboard.rpId ? {} : { rpId: url.hostname }),
    };
  }
  /** @type {string[]} */
  const kept = [];
  if (input.channels.length > 0) {
    const messaging = await services.settings.get("messaging");
    const channels = structuredClone(messaging.channels);
    for (const channel of input.channels) {
      const index = channels.findIndex((existing) => existing.id === channel.id);
      if (index !== -1 && !input.force) {
        if (channel.group && channel.group !== channels[index]?.group) kept.push(`messaging channel ${channel.id}`);
        continue;
      }
      const previous = index === -1 ? null : channels[index];
      const next = {
        ...(previous ?? { enabled: true, label: "", progress: true, commands: true, dm: true, options: {} }),
        id: channel.id,
        platform: channel.platform,
        group: channel.group ?? previous?.group ?? null,
        secrets: { ...previous?.secrets, ...channel.secrets },
      };
      if (index === -1) channels.push(next);
      else channels[index] = next;
    }
    if (JSON.stringify(channels) !== JSON.stringify(messaging.channels)) patches.messaging = { channels };
  }
  /** @type {string[]} */
  const changed = [];
  for (const [section, patch] of Object.entries(patches)) {
    const before = await services.settings.get(/** @type {any} */ (section));
    const after = mergePatch(before, patch);
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    if (section !== "messaging" && !fresh.has(section) && !input.force) {
      kept.push(section);
      continue;
    }
    await services.settings.update(section, patch, { by: "init" });
    changed.push(section);
  }
  return { changed, kept };
}

/**
 * @param {Record<string, unknown>} input
 * @param {Record<string, unknown>} existing
 */
function differs(input, existing) {
  return Object.entries(input).some(
    ([key, value]) => key !== "secret" && JSON.stringify(value) !== JSON.stringify(existing[key]),
  );
}

/**
 * Existing projects, people and accounts whose seed entry asks for something else: without `force` the seed leaves
 * them alone, and init has to say so instead of reporting success.
 * @param {ApiServices} services
 * @param {{ projects: Record<string, unknown>[], people: Record<string, unknown>[], accounts: Record<string, unknown>[] }} seed
 * @returns {Promise<string[]>}
 */
async function keptEntities(services, seed) {
  /** @type {string[]} */
  const kept = [];
  for (const project of seed.projects) {
    const existing = await services.projects.find(String(project.name));
    if (existing && differs(project, existing)) kept.push(`project ${project.name}`);
  }
  const people = await services.people.list();
  for (const person of seed.people) {
    const existing = people.find((candidate) => candidate.name === person.name);
    if (existing && differs(person, existing)) kept.push(`person ${person.name}`);
  }
  const accounts = await services.accounts.list();
  for (const account of seed.accounts) {
    const existing = accounts.find(
      (candidate) => candidate.provider === account.provider && candidate.label === account.label,
    );
    if (existing && differs(account, existing)) kept.push(`account ${account.provider}/${account.label}`);
  }
  return kept;
}

/**
 * Seeds data in order: the init file's `seed:`, then the flags. Both only fill what does not exist yet unless
 * `force`, so re-running init never undoes changes made later from the dashboard or the CLI.
 * @param {ApiServices} services
 * @param {InitInput} input
 * @param {NodeJS.ProcessEnv} env
 */
async function seedAll(services, input, env) {
  /** @type {SeedReport} */
  const seeded = { settings: [], projects: [], people: [], accounts: [] };
  /** @type {Set<string>} */
  const fresh = new Set();
  for (const section of SETTINGS_SECTIONS) {
    const written = await services.settings.isWritten(section);
    if (!written) fresh.add(section);
  }
  /** @type {string[]} */
  const kept = [];
  const fileSeed = input.file?.bootstrap.seed;
  if (fileSeed) {
    const parsed = bootstrapFileSchema.shape.seed.parse(fileSeed);
    if (!input.force) {
      const entities = await keptEntities(services, parsed);
      kept.push(...entities);
    }
    const report = await applySeed({ services, seed: parsed, force: Boolean(input.force), env, by: "init" });
    for (const key of /** @type {(keyof SeedReport)[]} */ (Object.keys(seeded))) seeded[key].push(...report[key]);
  }
  const owner = input.file?.init.owner;
  const people =
    owner && !input.people.some((person) => person.name === owner.name)
      ? [...input.people, { name: owner.name, roles: ["owner"], identities: owner.identities ?? {} }]
      : input.people;
  const flagSeed = { projects: input.projects, people, accounts: input.accounts };
  if (!input.force) {
    const entities = await keptEntities(services, flagSeed);
    for (const entity of entities) if (!kept.includes(entity)) kept.push(entity);
  }
  const report = await applySeed({
    services,
    seed: { settings: {}, ...flagSeed },
    force: Boolean(input.force),
    env,
    by: "init",
  });
  for (const key of /** @type {(keyof SeedReport)[]} */ (Object.keys(seeded))) {
    for (const name of report[key]) if (!seeded[key].includes(name)) seeded[key].push(name);
  }
  const flags = await applySettingFlags(services, input, fresh);
  return { seeded, settings: flags.changed, kept: [...kept, ...flags.kept] };
}

/**
 * Bootstraps (or re-applies) an installation: config.yaml, master key, node id, store migrations, settings and data
 * from flags and the init file, a dashboard setup code, optional agent CLIs and a systemd unit. Safe to re-run: the
 * config file is merged, seeds converge, and nothing is duplicated.
 * @param {InitInput} input
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (text: string) => void }} context
 * @returns {Promise<InitReport>}
 */
export async function runInit(input, { env, onStep = () => {} }) {
  const fileHome = typeof input.file?.bootstrap.home === "string" ? input.file.bootstrap.home : undefined;
  const home = resolve(input.home ?? fileHome ?? resolveHome(env));
  const configFile = initConfigFile(home, env);
  const paths = createPaths(home);
  await ensureHomeDirs(paths);

  /** @type {string[]} */
  const warnings = [];
  if (input.join) {
    onStep(`checking the primary at ${input.join.url}`);
    const plan = await prepareJoin({
      url: input.join.url,
      token: input.join.token,
      allowInsecure: input.join.insecure,
      nodeName: input.nodeName,
      labels: input.labels,
      capacity: input.capacity,
    });
    warnings.push(...plan.warnings);
    input = { ...input, join: { ...input.join, url: plan.cluster.primaryUrl } };
  }

  onStep(`writing ${configFile}`);
  const existing = await readExistingConfig(configFile);
  const merged = await mergedConfig(existing, input, home);
  const configState =
    existing === null ? "created" : stringifyYaml(existing) === stringifyYaml(merged) ? "unchanged" : "updated";
  const childEnv = { ...env, VESPIARY_HOME: home };
  if (configState !== "unchanged") await writeCheckedConfig(configFile, merged, { env: childEnv, home });

  const config = await loadBootstrapConfig({ env: childEnv, configFile, home });
  const masterKey = await loadMasterKey(config.masterKey, childEnv);
  const nodeId = await ensureNodeId(paths.nodeId);
  const daemonRunning = await daemonAnswers(config.socket);
  const satellite = config.cluster.mode === "satellite";

  /** @type {InitReport['via']} */
  let via = "none";
  /** @type {string[]} */
  let migrations = [];
  /** @type {SeedReport} */
  let seeded = { settings: [], projects: [], people: [], accounts: [] };
  /** @type {string[]} */
  let settings = [];
  /** @type {string[]} */
  let kept = [];
  /** @type {InitReport['setupCode']} */
  let setupCode = null;
  let setupCompleted = false;
  /** @type {string[]} */
  const next = [];

  if (daemonRunning) {
    via = "daemon";
    onStep("daemon is running: applying settings through it");
    const client = createClient({ kind: "socket", socket: config.socket });
    if (!satellite) {
      const result = await seedAll(createApiServices(client), input, childEnv);
      seeded = result.seeded;
      settings = result.settings;
      kept = result.kept;
      const code = await requestSetupCode(client);
      setupCompleted = code.completed;
      if (!code.completed) setupCode = { code: code.code, expiresAt: code.expiresAt };
    }
  } else {
    via = "store";
    onStep(`migrating the ${config.store.driver} store`);
    const log = createLogger({ level: "silent" });
    const store = openStore({ driver: config.store.driver, url: config.store.url, log });
    try {
      migrations = await migrate(store);
      if (!satellite) {
        const services = createServices({
          store,
          events: createEventBus({ onError: () => {} }),
          log,
          clock: createClock(),
          secrets: createSecrets(masterKey.key),
          paths,
          nodeId,
        });
        onStep("seeding settings, projects, people and accounts");
        const result = await seedAll(services, input, childEnv);
        seeded = result.seeded;
        settings = result.settings;
        kept = result.kept;
        const state = await services.webSessions.setupState();
        setupCompleted = state.completed;
      }
    } finally {
      await store.close();
    }
  }
  if (kept.length > 0) {
    warnings.push(
      `already configured, kept as is: ${kept.join(", ")} (re-run with --force to overwrite them with the given values)`,
    );
  }
  if (satellite && (input.projects.length || input.people.length || input.accounts.length || input.channels.length)) {
    next.push("satellites take settings and data from the primary: run project/people/account commands there");
  }

  /** @type {InstallResult[]} */
  let agents = [];
  if (input.installAgents.length > 0) {
    onStep(`installing ${input.installAgents.map((agent) => agent.name).join(", ")}`);
    const prefix = await userNpmPrefix(env);
    const steps = planAgentInstall(input.installAgents, { method: input.agentMethod ?? "npm", prefix, env });
    agents = await runAgentInstall(steps, { env });
    for (const agent of agents) if (agent.ok) next.push(`log in ${agent.agent}: ${agent.login}`);
  }

  /** @type {ServiceResult | null} */
  let service = null;
  if (input.service !== "none") {
    onStep("installing the systemd unit");
    const defaultConfig = configFile === join(home, "config.yaml");
    service = await installService({
      scope: input.service === "systemd-system" ? "system" : "user",
      home,
      configFile: defaultConfig ? null : configFile,
      env,
    });
    next.push(...service.hints);
  }

  const running = daemonRunning || Boolean(service?.systemctl?.ok);
  if (!daemonRunning && running && !satellite && !setupCompleted) {
    onStep("waiting for the daemon to answer");
    const answers = await waitForDaemon(config.socket, DAEMON_START_WAIT_MS);
    if (answers) {
      const code = await requestSetupCode(createClient({ kind: "socket", socket: config.socket }));
      setupCompleted = code.completed;
      if (!code.completed) setupCode = { code: code.code, expiresAt: code.expiresAt };
    }
  }
  const vespiary = `${homePrefix(home, env)}vespiary`;
  if (!running) next.unshift(`start the daemon: ${vespiary} daemon   (or: ${vespiary} install service)`);
  if (!satellite && input.orchestrator) {
    const provider = input.orchestrator.provider;
    next.push(
      `the daemon starts the orchestrator (${provider}) right away: log its CLI in or add an account first (${vespiary} accounts add ${provider} ...)`,
    );
  }
  if (!satellite && !setupCompleted) {
    next.push(
      setupCode
        ? "open the dashboard and enter the setup code to register your first passkey (HTTPS or localhost only)"
        : `once the daemon runs, get a setup code with \`${vespiary} setup-code\` (the daemon also logs one) and register a passkey in the dashboard`,
    );
  }

  return {
    home,
    configFile,
    config: configState,
    masterKey: { file: "file" in config.masterKey ? config.masterKey.file : null, created: masterKey.created },
    nodeId,
    mode: config.cluster.mode,
    via,
    migrations,
    seeded,
    settings,
    channels: input.channels.map((channel) => channel.id),
    setupCode,
    setupCompleted,
    dashboardUrl: dashboardUrl(config.listen, input.publicUrl),
    agents,
    service,
    daemonRunning,
    warnings,
    next,
  };
}
