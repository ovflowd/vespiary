import { z } from "zod";

import { requireRead } from "../api/auth/guard.js";
import { idParams, queryFlag, validate } from "../api/helpers.js";
import { invalid, notFound } from "../core/errors.js";
import { minimalEnv } from "../core/process.js";
import { shellJoin, shellQuote } from "../core/shell.js";
import { createClaudeAdapter } from "./claude.js";
import { createCodexAdapter } from "./codex.js";
import { createGrokAdapter } from "./grok.js";
import { createOpencodeAdapter } from "./opencode.js";
import { createPerplexityAdapter } from "./perplexity.js";
import { accountHome, createAccountTester } from "./testers.js";

/** @import { DetectResult, ProviderAdapter, RoleQuery } from './types.js' */
/** @import { Settings } from '../config/settings.js' */

const ADAPTERS = Object.freeze([
  createClaudeAdapter(),
  createCodexAdapter(),
  createOpencodeAdapter(),
  createGrokAdapter(),
  createPerplexityAdapter(),
]);

/** @returns {ProviderAdapter[]} every adapter, in a stable order */
export function listProviders() {
  return [...ADAPTERS];
}

/**
 * @param {string} id
 * @returns {ProviderAdapter}
 */
export function getProvider(id) {
  const adapter = ADAPTERS.find((candidate) => candidate.id === id);
  if (!adapter) throw notFound(`unknown provider ${JSON.stringify(id)}`);
  return adapter;
}

/**
 * Why `provider` cannot fill `query.role` with these settings, or null when it can.
 * @param {string} provider
 * @param {Omit<RoleQuery, 'settings'> & { providers: Record<string, any> }} query
 * @returns {string | null}
 */
export function roleProblem(provider, query) {
  return adapterRoleProblem(getProvider(provider), query);
}

/**
 * `roleProblem` for an adapter in hand (an injected one too), with what detection found when it is known: it can
 * narrow the capabilities (Grok over OpenCode). Capabilities follow the model the role runs, the role's own before
 * the provider's, since for Perplexity the model decides what it can do.
 * @param {ProviderAdapter} adapter
 * @param {Omit<RoleQuery, 'settings'> & { providers: Record<string, any> }} query
 * @param {DetectResult | null} [detected]
 * @returns {string | null}
 */
export function adapterRoleProblem(adapter, query, detected = null) {
  const provider = adapter.id;
  const settings = query.providers[provider] ?? {};
  if (settings.enabled === false) return `${adapter.label} is disabled (providers.${provider}.enabled)`;
  const caps = adapter.capabilitiesFor(query.model ? { ...settings, model: query.model } : settings, detected);
  if (query.role === "orchestrator") {
    if (!caps.orchestrator) return adapter.checkRole({ ...query, settings }) ?? `${adapter.label} cannot orchestrate`;
    if (query.mode === "tmux" && !caps.interactive) {
      return `${adapter.label} has no interactive mode: use mode headless`;
    }
    if (query.mode === "headless" && !caps.headless) return `${adapter.label} has no headless mode: use mode tmux`;
  } else if (!caps.swarm) {
    return adapter.checkRole({ ...query, settings }) ?? `${adapter.label} cannot run swarm jobs`;
  }
  return adapter.checkRole({ ...query, settings });
}

/**
 * Settings validator: refuses a provider in a role it cannot do. Only the roles the changed section touches are
 * checked, so an unrelated edit is never blocked by an older choice.
 * @param {string} section
 * @param {Settings} all
 * @returns {string | undefined}
 */
export function validateProviderRoles(section, all) {
  /** @type {string[]} */
  const problems = [];
  const providers = all.providers;
  if (section === "orchestrator" || section === "providers") {
    const problem = roleProblem(all.orchestrator.provider, {
      role: "orchestrator",
      model: all.orchestrator.model,
      mode: all.orchestrator.mode,
      providers,
    });
    if (problem) problems.push(`orchestrator: ${problem}`);
  }
  if (section === "swarm" || section === "providers") {
    const problem = roleProblem(all.swarm.provider, {
      role: "swarm",
      model: all.swarm.model,
      jobMode: all.swarm.defaultMode,
      providers,
    });
    if (problem) problems.push(`swarm: ${problem}`);
    if (all.swarm.review.enabled) {
      const reviewer = all.swarm.review.provider ?? all.swarm.provider;
      const reviewProblem = roleProblem(reviewer, {
        role: "review",
        model: reviewer === all.swarm.provider ? all.swarm.model : null,
        jobMode: "ro",
        providers,
      });
      if (reviewProblem) problems.push(`swarm.review: ${reviewProblem}`);
    }
  }
  return problems.length > 0 ? problems.join("; ") : undefined;
}

/**
 * Caches `detect()` per provider, so status pages and the executor do not spawn version checks on every call.
 * @param {{ ttlMs?: number, env?: NodeJS.ProcessEnv, now?: () => number, getProvider?: (id: string) => ProviderAdapter }} [options]
 */
export function createDetector(options = {}) {
  const lookup = options.getProvider ?? getProvider;
  const ttlMs = options.ttlMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  /** @type {Map<string, { at: number, key: string, result: Promise<DetectResult> }>} */
  const cache = new Map();
  return {
    /**
     * @param {string} id
     * @param {Record<string, any>} providers  the `providers` settings section
     * @param {{ force?: boolean }} [opts]
     * @returns {Promise<DetectResult>}
     */
    detect(id, providers, opts = {}) {
      const adapter = lookup(id);
      const settings = providers[id] ?? {};
      const key = JSON.stringify([settings.command, settings.via, providers.opencode?.command, settings.env]);
      const hit = cache.get(id);
      if (!opts.force && hit && hit.key === key && now() - hit.at < ttlMs) return hit.result;
      const env = { ...minimalEnv(options.env ?? process.env), ...settings.env };
      const result = adapter
        .detect({ settings, allProviders: providers, env })
        .catch((error) => ({ installed: false, detail: /** @type {Error} */ (error).message }));
      cache.set(id, { at: now(), key, result });
      return result;
    },
  };
}

const detectQuery = z.strictObject({ refresh: queryFlag });

/**
 * @param {ProviderAdapter} adapter
 * @param {Settings} all
 * @param {DetectResult} detected
 */
function describe(adapter, all, detected) {
  const settings = all.providers[/** @type {keyof Settings['providers']} */ (adapter.id)];
  const orchestratorModel = all.orchestrator.provider === adapter.id ? all.orchestrator.model : null;
  const swarmModel = all.swarm.provider === adapter.id ? all.swarm.model : null;
  return {
    id: adapter.id,
    label: adapter.label,
    enabled: settings.enabled,
    capabilities: adapter.capabilitiesFor(settings, detected),
    credentialEnv: adapter.credentialEnv,
    detected,
    roles: {
      orchestrator: roleProblem(adapter.id, {
        role: "orchestrator",
        model: orchestratorModel,
        mode: all.orchestrator.mode,
        providers: all.providers,
      }),
      swarm: roleProblem(adapter.id, { role: "swarm", model: swarmModel, jobMode: "rw", providers: all.providers }),
      research: roleProblem(adapter.id, { role: "swarm", model: swarmModel, jobMode: "ro", providers: all.providers }),
    },
  };
}

/** @returns {import('../modules.js').Module} */
export function createModule() {
  const detector = createDetector();
  /** @type {(() => void)[]} */
  let cleanups = [];

  return {
    name: "providers",

    async start(ctx) {
      const { services } = ctx;
      cleanups.push(services.settings.registerValidator((section, _value, all) => validateProviderRoles(section, all)));
      for (const adapter of ADAPTERS) {
        const tester = createAccountTester(adapter, {
          home: ctx.paths.home,
          providers: () => services.settings.get("providers"),
        });
        cleanups.push(services.accounts.registerTester(adapter.id, tester));
      }
    },

    async stop() {
      for (const cleanup of cleanups) cleanup();
      cleanups = [];
    },

    async routes(app, ctx) {
      app.get("/providers", { preHandler: requireRead() }, async (request) => {
        const { refresh } = validate(detectQuery, request.query);
        const all = await ctx.services.settings.getAll();
        /** @type {ReturnType<typeof describe>[]} */
        const providers = [];
        for (const adapter of ADAPTERS) {
          const detected = await detector.detect(adapter.id, all.providers, { force: refresh });
          providers.push(describe(adapter, all, detected));
        }
        return { providers };
      });

      app.get("/providers/:id", { preHandler: requireRead() }, async (request) => {
        const { id } = validate(idParams, request.params);
        const { refresh } = validate(detectQuery, request.query);
        const adapter = getProvider(id);
        const all = await ctx.services.settings.getAll();
        const detected = await detector.detect(adapter.id, all.providers, { force: refresh });
        return describe(adapter, all, detected);
      });

      // The per-account home a `cli_login` account runs with, and the command that signs the CLI in there.
      app.get("/accounts/:id/login", { preHandler: requireRead() }, async (request) => {
        const { id } = validate(idParams, request.params);
        const account = await ctx.services.accounts.get(id);
        const adapter = getProvider(account.provider);
        if (account.authKind !== "cli_login") {
          throw invalid(`account ${account.id} uses ${account.authKind === "api_key" ? "an API key" : "a token"}`);
        }
        if (!adapter.login) throw invalid(`${adapter.label} has no CLI login: add an API key account instead`);
        const providers = await ctx.services.settings.get("providers");
        const settings = /** @type {{ command?: string }} */ (
          providers[/** @type {keyof typeof providers} */ (adapter.id)]
        );
        const home = accountHome(ctx.paths.home, account.id);
        const env = adapter.credentialEnvFor("cli_login", null, home);
        const argv = [settings.command ?? adapter.id, ...adapter.login.args];
        const command = [
          ...Object.entries(env).map(([name, value]) => `${name}=${shellQuote(value)}`),
          shellJoin(argv),
        ];
        return {
          accountId: account.id,
          provider: adapter.id,
          home,
          env,
          command: command.join(" "),
          note: adapter.login.note,
        };
      });
    },
  };
}
