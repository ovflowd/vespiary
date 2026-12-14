import { join } from "node:path";

import { z } from "zod";

import { requireAdmin, requireRead } from "../api/auth/guard.js";
import { validate } from "../api/helpers.js";
import { readTail, writeJsonAtomic } from "../core/fs.js";
import { classifyTool, compilePatterns, describeRules } from "./gate-rules.js";
import { GATE_AUDIT_FILE, GATE_CONFIG_FILE, gateProtection, rulesFromConfig } from "./gate.js";
import { signerStatus } from "./signer.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { GateConfig } from './gate.js' */

const checkBody = z.union([
  z.strictObject({ tool: z.literal("Bash").default("Bash"), command: z.string().min(1).max(20_000) }),
  z.strictObject({ tool: z.string().min(1).max(64), path: z.string().min(1).max(4096) }),
]);

/**
 * @param {ModuleContext} ctx
 * @returns {Promise<GateConfig>}
 */
export async function buildGateConfig(ctx) {
  const security = await ctx.services.settings.get("security");
  const messaging = await ctx.services.settings.get("messaging");
  const { paths } = ctx;
  return {
    enabled: security.gate.enabled,
    extraAsk: security.gate.extraAsk,
    extraDeny: security.gate.extraDeny,
    approvalTimeoutSec: messaging.approvals.timeoutSec,
    ...gateProtection(paths),
    auditLog: join(paths.logs, GATE_AUDIT_FILE),
  };
}

/** @param {ModuleContext} ctx */
async function writeGateConfig(ctx) {
  const config = await buildGateConfig(ctx);
  await writeJsonAtomic(join(ctx.paths.home, GATE_CONFIG_FILE), config, { mode: 0o600 });
}

/**
 * Rejects settings whose extra gate patterns are not valid regular expressions (they would be silently skipped).
 * @param {string} section
 * @param {any} value
 */
export function validateGateSettings(section, value) {
  if (section !== "security") return undefined;
  const { invalid } = compilePatterns([...value.gate.extraAsk, ...value.gate.extraDeny]);
  if (invalid.length === 0) return undefined;
  return `security.gate: invalid pattern ${invalid.map((entry) => `${JSON.stringify(entry.source)} (${entry.error})`).join(", ")}`;
}

/**
 * The `security` module: keeps `$VESPIARY_HOME/gate.json` (read by every `vespiary gate` hook process) in step with the
 * settings, validates gate settings, and serves the gate's rules, a dry-run checker and its audit log.
 * @returns {import('../modules.js').Module}
 */
export function createModule() {
  /** @type {(() => void)[]} */
  let cleanups = [];

  return {
    name: "security",

    async start(ctx) {
      await writeGateConfig(ctx);
      cleanups.push(ctx.services.settings.registerValidator(validateGateSettings));
      cleanups.push(
        ctx.events.on("settings.changed", (event) => {
          if (event.data.section !== "security" && event.data.section !== "messaging") return;
          writeGateConfig(ctx).catch((error) => {
            ctx.log.error({ err: error }, "could not rewrite the gate config");
          });
        }),
      );
    },

    async stop() {
      for (const cleanup of cleanups) cleanup();
      cleanups = [];
    },

    async routes(app, ctx) {
      app.get("/security/gate", { preHandler: requireRead() }, async () => {
        const config = await buildGateConfig(ctx);
        return { config, rules: describeRules() };
      });

      // A dry run of the hook's classifier, so owners can test their extra patterns from the dashboard or CLI.
      app.post("/security/gate/check", { preHandler: requireRead() }, async (request) => {
        const body = validate(checkBody, request.body, "body");
        const config = await buildGateConfig(ctx);
        const input = "command" in body ? { command: body.command } : { file_path: body.path };
        const verdict = classifyTool(body.tool, input, rulesFromConfig(config));
        return { decision: verdict?.decision ?? null, why: verdict?.why ?? null };
      });

      app.get("/security/gate/audit", { preHandler: requireAdmin() }, async (request) => {
        const { tail } = validate(
          z.object({ tail: z.coerce.number().int().min(1).max(5000).default(200) }),
          request.query,
          "query",
        );
        const { text } = await readTail(join(ctx.paths.logs, GATE_AUDIT_FILE), tail);
        const entries = text
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          });
        return { entries };
      });

      app.get("/security/signer", { preHandler: requireRead() }, async () => {
        const executor = await ctx.services.settings.get("executor");
        const status = await signerStatus({ socket: executor.signing.socket });
        return { enabled: executor.signing.enabled, ...status };
      });
    },
  };
}
