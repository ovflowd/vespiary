import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { invalid } from "../core/errors.js";
import { minimalEnv } from "../core/process.js";
import { adapterRoleProblem, createDetector } from "../providers/index.js";
import { accountCredential } from "../providers/testers.js";
import { gateHookArgv, GATE_CONFIG_FILE } from "../security/gate.js";
import { buildInstructions, writeInstructions } from "./prompt.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { BuildOptions, Invocation, ProviderAdapter } from '../providers/types.js' */

/**
 * @typedef {object} Prepared
 * @property {import('../config/settings.js').Settings} all
 * @property {import('../config/settings.js').Settings['orchestrator']} settings
 * @property {ProviderAdapter} adapter
 * @property {import('../providers/types.js').AccountCredential | null} account
 * @property {BuildOptions} build
 * @property {(invocation: Invocation) => Record<string, string>} envFor
 */

/**
 * What a session or a turn needs before it starts: the provider and what is installed of it, the account, the
 * orchestrator's token, its instructions, and the adapter's build options and environment.
 * @param {object} deps
 * @param {ModuleContext} deps.ctx
 * @param {(id: string) => ProviderAdapter} deps.getProvider
 * @param {string} deps.apiUrl
 * @param {NodeJS.ProcessEnv} deps.env
 */
export function createSessionSetup({ ctx, getProvider, apiUrl, env }) {
  const { services, paths } = ctx;
  const detector = createDetector({ env, getProvider });
  const gateConfigFile = join(paths.home, GATE_CONFIG_FILE);
  const filesDir = join(paths.orchestrator, ".vespiary");
  let token = /** @type {string | null} */ (null);

  const issueToken = async () => {
    await services.tokens.revokeScope("orchestrator");
    const created = await services.tokens.create({
      label: "orchestrator",
      role: "orchestrator",
      scope: "orchestrator",
    });
    token = created.token;
    return created.token;
  };

  const refreshInstructions = async () => {
    const all = await services.settings.getAll();
    const adapter = getProvider(all.orchestrator.provider);
    const projects = await services.projects.list();
    const text = await buildInstructions({ settings: all, projects });
    await mkdir(paths.orchestrator, { recursive: true, mode: 0o700 });
    await writeInstructions({ dir: paths.orchestrator, fileName: adapter.instructionsFile, text });
  };

  /**
   * @param {'tmux' | 'headless'} mode
   * @param {{ preferAccount?: string | null }} [options]  the account the session to resume was made with
   * @returns {Promise<Prepared>}
   */
  const prepare = async (mode, options = {}) => {
    const all = await services.settings.getAll();
    const settings = all.orchestrator;
    const adapter = getProvider(settings.provider);
    const detected = await detector.detect(adapter.id, all.providers);
    if (!detected.installed) {
      throw invalid(`${adapter.label} is not installed${detected.detail ? `: ${detected.detail}` : ""}`);
    }
    const problem = adapterRoleProblem(
      adapter,
      { role: "orchestrator", model: settings.model, mode, providers: all.providers },
      detected,
    );
    if (problem) throw invalid(problem);
    const picked = await services.accounts.pick(adapter.id, {
      pinned: settings.account,
      prefer: options.preferAccount ?? null,
    });
    let account = null;
    if (picked) account = await accountCredential(services.accounts, paths.home, picked);
    let bearer = token;
    if (!bearer) bearer = await issueToken();
    await refreshInstructions();
    await mkdir(filesDir, { recursive: true, mode: 0o700 });
    const providerSettings = all.providers[/** @type {keyof typeof all.providers} */ (adapter.id)];
    /** @type {BuildOptions} */
    const build = {
      cwd: paths.orchestrator,
      settings: providerSettings,
      allProviders: all.providers,
      model: settings.model,
      mcp: { url: `${apiUrl}/mcp`, token: bearer },
      gateCommand: all.security.gate.enabled
        ? gateHookArgv({ scope: "orchestrator", configFile: gateConfigFile })
        : null,
      approvalTimeoutSec: all.messaging.approvals.timeoutSec,
      filesDir,
      account,
      detected,
    };
    /** @param {Invocation} invocation */
    const envFor = (invocation) => ({
      ...minimalEnv(env),
      TERM: "xterm-256color",
      ...providerSettings.env,
      ...invocation.env,
      VESPIARY_URL: apiUrl,
      VESPIARY_TOKEN: bearer,
      VESPIARY_HOME: paths.home,
      VESPIARY_GATE_CONFIG: gateConfigFile,
    });
    return { all, settings, adapter, account, build, envFor };
  };

  return { prepare, refreshInstructions };
}

/** @typedef {ReturnType<typeof createSessionSetup>} SessionSetup */
