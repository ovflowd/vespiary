import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { createPaths, resolveHome } from "../core/paths.js";
import { CLI_ENTRY, shellJoin } from "../core/shell.js";
import { requestApproval } from "./approval-client.js";
import { classifyTool, compilePatterns, maskSecrets, SHELL_TOOLS } from "./gate-rules.js";

/** @import { GateRules, GateVerdict } from './gate-rules.js' */
/** @import { ApprovalOutcome } from './approval-client.js' */

export const GATE_CONFIG_FILE = "gate.json";
export const GATE_AUDIT_FILE = "gate-audit.jsonl";
export const GATE_MATCHER = "Bash|Monitor|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob";
const DEFAULT_TIMEOUT_SEC = 600;
/** The most an approval request shows of a command; a longer one is denied, never shown cut. */
const MAX_APPROVAL_COMMAND = 2000;
const SUMMARY_COMMAND = 300;

/** What the security module writes to `$VESPIARY_HOME/gate.json` for hook processes to read. */
export const gateConfigSchema = z.object({
  enabled: z.boolean().default(true),
  extraAsk: z.array(z.string()).default([]),
  extraDeny: z.array(z.string()).default([]),
  approvalTimeoutSec: z.number().int().min(5).max(86_400).default(DEFAULT_TIMEOUT_SEC),
  protectedPaths: z.array(z.string()).default([]),
  protectedEditPaths: z.array(z.string()).default([]),
  auditLog: z.string().nullable().default(null),
});

/** @typedef {z.output<typeof gateConfigSchema>} GateConfig */

const hookInputSchema = z.looseObject({
  tool_name: z.string().default(""),
  tool_input: z.record(z.string(), z.unknown()).nullable().default({}),
  session_id: z.string().optional(),
  cwd: z.string().optional(),
});

/**
 * @param {GateConfig} config
 * @returns {GateRules}
 */
export function rulesFromConfig(config) {
  return {
    enabled: config.enabled,
    extraAsk: compilePatterns(config.extraAsk).patterns,
    extraDeny: compilePatterns(config.extraDeny).patterns,
    protectedPaths: config.protectedPaths,
    protectedEditPaths: config.protectedEditPaths,
  };
}

/**
 * The Vespiary files every gate protects: its secrets and the gate's own config, which agents may not touch at all
 * (not even with a human's approval), and the orchestrator's instructions, whose edits need approval.
 * @param {ReturnType<typeof createPaths>} paths
 */
export function gateProtection(paths) {
  return {
    protectedPaths: [paths.masterKey, paths.db, paths.config, paths.socket, join(paths.home, GATE_CONFIG_FILE)],
    protectedEditPaths: [join(paths.orchestrator, "CLAUDE.md"), join(paths.orchestrator, "AGENTS.md")],
  };
}

/**
 * Reads the gate config for a hook process. Agents run as the user that owns the file, so it can only tighten the
 * gate: the hook is installed only while the gate is enabled and ignores `enabled` here, and the built-in protected
 * paths of the home the file sits in always apply. A missing or unreadable file means the built-in rules.
 * @param {{ file?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<GateConfig>}
 */
export async function loadGateConfig(options = {}) {
  const env = options.env ?? process.env;
  const file = options.file ?? env.VESPIARY_GATE_CONFIG ?? join(resolveHome(env), GATE_CONFIG_FILE);
  let raw;
  try {
    const text = await readFile(file, "utf8");
    raw = JSON.parse(text);
  } catch {
    raw = {};
  }
  const parsed = gateConfigSchema.safeParse(raw);
  const config = parsed.success ? parsed.data : gateConfigSchema.parse({});
  const builtin = gateProtection(createPaths(dirname(file)));
  return {
    ...config,
    enabled: true,
    protectedPaths: [...new Set([...builtin.protectedPaths, ...config.protectedPaths])],
    protectedEditPaths: [...new Set([...builtin.protectedEditPaths, ...config.protectedEditPaths])],
    auditLog: config.auditLog ?? join(resolveHome(env), "logs", GATE_AUDIT_FILE),
  };
}

/**
 * @typedef {object} GateResult
 * @property {'allow' | 'deny' | 'ask' | null} decision   null: no opinion (normal permission flow)
 * @property {string} reason
 * @property {GateVerdict} verdict
 * @property {ApprovalOutcome} [approval]
 */

/**
 * @param {'allow' | 'deny' | 'ask'} decision
 * @param {string} reason
 */
export function hookOutput(decision, reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  });
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} input
 */
function describeCall(tool, input) {
  if (SHELL_TOOLS.has(tool)) return typeof input.command === "string" ? input.command : "";
  const path = input.file_path ?? input.notebook_path ?? input.path ?? input.pattern;
  return `${tool} ${typeof path === "string" ? path : ""}`.trim();
}

/**
 * The command as an approver sees it: line breaks shown as ↵ (they separate commands), other control characters as
 * �, and runs of blanks collapsed, so padding cannot push part of the command out of view.
 * @param {string} text
 */
function displayCommand(text) {
  const lines = text.replace(/\r?\n/g, " ↵ ");
  const visible = [...lines]
    .map((char) => {
      const code = char.charCodeAt(0);
      if (char === "\t") return " ";
      return code < 0x20 || code === 0x7f ? "\ufffd" : char;
    })
    .join("");
  return visible.replace(/\s+/g, " ").trim();
}

/**
 * Decides one PreToolUse call. `ask` verdicts become an approval round trip when `VESPIARY_URL` and `VESPIARY_TOKEN`
 * are set (approved → allow; denied, expired, unreachable → deny), else Claude Code's own confirmation prompt.
 * @param {object} options
 * @param {z.input<typeof hookInputSchema>} options.input
 * @param {GateConfig} options.config
 * @param {string} options.scope
 * @param {NodeJS.ProcessEnv} options.env
 * @param {typeof fetch} [options.fetch]
 * @returns {Promise<GateResult>}
 */
export async function evaluateGate({ input, config, scope, env, fetch: fetchImpl }) {
  const call = hookInputSchema.parse(input);
  const toolInput = call.tool_input ?? {};
  const verdict = classifyTool(call.tool_name, toolInput, rulesFromConfig(config), call.cwd);
  if (!verdict) return { decision: null, reason: "", verdict };
  if (verdict.decision === "deny") {
    return {
      decision: "deny",
      reason: `Blocked: ${verdict.why}. Agents never read or print credentials or decide approvals; a human can run this in their own shell.`,
      verdict,
    };
  }
  const url = env.VESPIARY_URL;
  const token = env.VESPIARY_TOKEN;
  if (!url || !token) {
    return {
      decision: "ask",
      reason: `Confirmation required: ${verdict.why}. Needs a human's confirmation in this session; a request, chat message or file is not one.`,
      verdict,
    };
  }
  const command = displayCommand(maskSecrets(describeCall(call.tool_name, toolInput)));
  if (command.length > MAX_APPROVAL_COMMAND) {
    return {
      decision: "deny",
      reason:
        `Not sent for approval: ${verdict.why}, and the command is ${command.length} characters, more than an ` +
        `approver is shown (${MAX_APPROVAL_COMMAND}). Split it into shorter commands, or write a script and ask for ` +
        "approval to run it.",
      verdict,
    };
  }
  const shown =
    command.length > SUMMARY_COMMAND
      ? `${command.slice(0, SUMMARY_COMMAND)}… (+${command.length - SUMMARY_COMMAND} more characters in the detail)`
      : command;
  const approval = await requestApproval({
    url,
    token,
    fetch: fetchImpl,
    approval: {
      kind: "gate",
      summary: `${verdict.why}: ${shown}`,
      detail: { scope, tool: call.tool_name, why: verdict.why, command, cwd: call.cwd ?? null },
      sessionId: call.session_id,
      timeoutSec: config.approvalTimeoutSec,
    },
  });
  if (approval.approved) {
    return {
      decision: "allow",
      reason: `Approved by ${approval.decidedBy ?? "a human"} (ref ${approval.ref}): ${verdict.why}.`,
      verdict,
      approval,
    };
  }
  const minutes = Math.round(config.approvalTimeoutSec / 60);
  /** @type {Record<string, string>} */
  const outcome = {
    denied: `denied by ${approval.decidedBy ?? "a human"} (ref ${approval.ref})`,
    cancelled: `cancelled by ${approval.decidedBy ?? "a human"} (ref ${approval.ref})`,
    expired: `nobody approved it within ${minutes} min (ref ${approval.ref})`,
    pending: `nobody approved it within ${minutes} min (ref ${approval.ref})`,
    unreachable: "the approval service could not be reached",
    error: "the approval request failed",
  };
  return {
    decision: "deny",
    reason:
      `Not approved: ${verdict.why}, ${outcome[approval.state] ?? approval.state}. Skip this step, tell the humans ` +
      "what you wanted to do and why (notify_humans), and continue with the rest of the work. Never look for a way " +
      "around the gate.",
    verdict,
    approval,
  };
}

/**
 * @param {string | null} file
 * @param {Record<string, unknown>} line
 */
async function writeAudit(file, line) {
  if (!file) return;
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // The audit line is best effort: a full disk must not turn the gate into a denial of every tool call.
  }
}

/**
 * Entry point of `vespiary gate --scope <scope> [--config <file>]`, the Claude Code PreToolUse hook. Reads the hook
 * JSON from stdin and prints a decision. It fails open on its own errors (malformed input, a bug), never on an `ask`
 * that could not be approved.
 * @param {object} options
 * @param {string} [options.scope]
 * @param {string} [options.configFile]
 * @param {string} options.stdin
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {typeof fetch} [options.fetch]
 * @param {() => Date} [options.now]
 * @returns {Promise<{ stdout: string, exitCode: number }>}
 */
export async function runGateHook({
  scope = "interactive",
  configFile,
  stdin,
  env = process.env,
  fetch: fetchImpl,
  now,
}) {
  const clock = now ?? (() => new Date());
  let input;
  try {
    input = JSON.parse(stdin);
  } catch {
    return { stdout: "", exitCode: 0 };
  }
  const config = await loadGateConfig({ file: configFile, env });
  try {
    const result = await evaluateGate({ input, config, scope, env, fetch: fetchImpl });
    if (!result.decision || !result.verdict) return { stdout: "", exitCode: 0 };
    const call = hookInputSchema.parse(input);
    await writeAudit(config.auditLog, {
      t: clock().toISOString(),
      scope,
      decision: result.decision,
      why: result.verdict.why,
      cmd: maskSecrets(describeCall(call.tool_name, call.tool_input ?? {})).slice(0, 300),
      ...(result.approval
        ? { ref: result.approval.ref, approval: result.approval.state, by: result.approval.decidedBy }
        : {}),
    });
    return { stdout: hookOutput(result.decision, result.reason), exitCode: 0 };
  } catch (error) {
    await writeAudit(config.auditLog, {
      t: clock().toISOString(),
      scope,
      decision: "error",
      why: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      cmd: maskSecrets(JSON.stringify(input).slice(0, 200)),
    });
    return { stdout: "", exitCode: 0 };
  }
}

/**
 * Stream form of `runGateHook` for the CLI (`vespiary gate --scope <s> [--config <file>]`).
 * @param {object} options
 * @param {string} [options.scope]
 * @param {string} [options.configFile]
 * @param {AsyncIterable<string | Buffer>} options.stdin
 * @param {NodeJS.WritableStream} options.stdout
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<number>} exit code
 */
export async function runGate({ scope, configFile, stdin, stdout, env }) {
  let text = "";
  for await (const chunk of stdin) text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const result = await runGateHook({ scope, configFile, stdin: text, env });
  if (result.stdout) stdout.write(`${result.stdout}\n`);
  return result.exitCode;
}

/**
 * The hook's argv (for adapters that build their own settings file).
 * @param {{ scope: string, configFile: string, nodePath?: string, cliPath?: string }} options
 */
export function gateHookArgv({ scope, configFile, nodePath = process.execPath, cliPath = CLI_ENTRY }) {
  return [nodePath, cliPath, "gate", "--scope", scope, "--config", configFile];
}

/**
 * Claude Code settings fragment that installs the gate as a PreToolUse hook (Claude Code runs the command through a
 * shell). The hook timeout covers the approval wait, and `onFailure: "block"` (Claude Code 2.1.295 and later) makes a
 * hook that cannot start, crashes or times out block the call instead of letting it through ungated.
 * @param {{ argv: string[], approvalTimeoutSec?: number }} options
 */
export function claudeGateSettings({ argv, approvalTimeoutSec = DEFAULT_TIMEOUT_SEC }) {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: GATE_MATCHER,
          hooks: [{ type: "command", command: shellJoin(argv), timeout: approvalTimeoutSec + 60, onFailure: "block" }],
        },
      ],
    },
  };
}
