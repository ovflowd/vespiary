import { pathExists, writeFileAtomic } from "../core/fs.js";
import { runCommand } from "../core/process.js";

/** @import { Capabilities, DetectResult, UsageEntry } from './types.js' */

/**
 * Runs `<command> --version` and reports whether the CLI is installed.
 * @param {string} command
 * @param {Record<string, string> | undefined} env
 * @param {string[]} [args]
 * @returns {Promise<DetectResult>}
 */
export async function detectVersion(command, env, args = ["--version"]) {
  const result = await runCommand(command, args, { env, timeoutMs: 15_000 });
  if (result.code === null) {
    return {
      installed: false,
      detail: result.errorCode === "ENOENT" ? `${command} not found on PATH` : `${command}: ${result.error}`,
    };
  }
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (result.code !== 0) return { installed: true, detail: firstLine(output) || `exit code ${result.code}` };
  const version = /\d+\.\d+\.\d+(?:[-+.][\w.]+)?/.exec(output)?.[0];
  return version ? { installed: true, version } : { installed: true, detail: firstLine(output) };
}

/** @param {string} text */
export const firstLine = (text) => text.split("\n", 1)[0]?.trim().slice(0, 300) ?? "";

/**
 * @param {string} line
 * @returns {Record<string, any> | null}
 */
export function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value */
export const count = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
};

/** @param {unknown} value */
export const money = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

/**
 * @param {Partial<UsageEntry>} entry
 * @returns {UsageEntry}
 */
export function usageEntry(entry) {
  return {
    model: entry.model ?? null,
    inputTokens: count(entry.inputTokens),
    outputTokens: count(entry.outputTokens),
    cacheReadTokens: count(entry.cacheReadTokens),
    cacheWriteTokens: count(entry.cacheWriteTokens),
    reasoningTokens: count(entry.reasoningTokens),
    costUsd: money(entry.costUsd),
  };
}

/**
 * @param {Partial<Capabilities>} overrides
 * @returns {Capabilities}
 */
export function capabilities(overrides) {
  return {
    orchestrator: false,
    swarm: false,
    headless: false,
    interactive: false,
    hooks: false,
    sandbox: false,
    mcp: false,
    ...overrides,
  };
}

/**
 * TOML basic string. JSON escapes are a subset of TOML's for the characters that occur in URLs, paths and names.
 * @param {string} value
 */
export const tomlString = (value) => JSON.stringify(value);

/**
 * Generic idle-detection hints for TUIs that show "esc to interrupt" while working. The dialog row matches a numbered
 * choice with the cursor on any option, since some dialogs focus "No" (Claude Code's API key prompt does).
 */
export const COMMON_BUSY = [/esc to interrupt/i, /esc to cancel/i];
export const COMMON_DIALOG = [/Do you want to proceed\?/, /❯\s*\d+\.\s*(Yes|No)\b/, /\(y\/n\)/i, /Allow this/i];

/**
 * Writes an invocation's files; `onlyIfMissing` ones are left alone when they exist.
 * @param {import('./types.js').Invocation['files']} files
 * @returns {Promise<string[]>} the paths written
 */
export async function writeInvocationFiles(files) {
  /** @type {string[]} */
  const written = [];
  for (const file of files) {
    if (file.onlyIfMissing) {
      const exists = await pathExists(file.path);
      if (exists) continue;
    }
    await writeFileAtomic(file.path, file.content, { mode: file.mode });
    written.push(file.path);
  }
  return written;
}
