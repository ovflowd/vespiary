import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { createUsageAccumulator } from "../providers/usage.js";

/** @import { ProviderEvent, UsageEntry } from '../providers/types.js' */

const OUTPUT_TAIL_LINES = 400;

/**
 * @typedef {object} TurnResult
 * @property {number | null} exitCode
 * @property {string | null} sessionId
 * @property {UsageEntry[]} usage
 * @property {string} text           the turn's assistant text (for the pane view)
 * @property {string | null} error
 */

/**
 * @typedef {(command: string, args: string[], options: { cwd: string, env: Record<string, string>,
 *   stdio: ['pipe', 'pipe', 'pipe'] }) => import('node:child_process').ChildProcess} Spawner
 */

/**
 * Runs one headless orchestrator turn: the provider's `buildHeadlessTurn` command with the prompt on stdin, its JSON
 * stream parsed with the adapter's `parseOutputLine`.
 * @param {object} options
 * @param {{ command: string, args: string[], env: Record<string, string>, stdin: 'prompt' | 'ignore' }} options.invocation
 * @param {(line: string) => ProviderEvent | null} options.parseLine
 * @param {string} options.cwd
 * @param {string} options.prompt
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 * @param {Spawner} [options.spawn]
 * @returns {Promise<TurnResult>}
 */
export function runHeadlessTurn({ invocation, parseLine, cwd, prompt, timeoutMs, signal, spawn: spawner = spawn }) {
  return new Promise((resolve) => {
    const child = spawner(invocation.command, invocation.args, {
      cwd,
      env: invocation.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const usage = createUsageAccumulator();
    /** @type {string[]} */
    const text = [];
    let sessionId = /** @type {string | null} */ (null);
    let error = /** @type {string | null} */ (null);
    let stderr = "";
    let settled = false;

    const kill = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    };
    const timer = setTimeout(() => {
      error = `turn timed out after ${Math.round(timeoutMs / 60_000)} min`;
      kill();
    }, timeoutMs);
    timer.unref();
    const onAbort = () => {
      error = "turn aborted";
      kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    /** @param {number | null} exitCode */
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (exitCode !== 0 && !error) error = stderr.trim().split("\n").at(-1) || `exit code ${exitCode}`;
      resolve({ exitCode, sessionId, usage: usage.result(), text: text.slice(-OUTPUT_TAIL_LINES).join("\n"), error });
    };

    child.on("error", (spawnError) => {
      error = `cannot start ${invocation.command}: ${spawnError.message}`;
      finish(null);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4000);
    });
    if (child.stdout) {
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        const event = parseLine(line);
        if (!event) return;
        if (event.usage) usage.add(event.usage);
        if (event.sessionId) sessionId = event.sessionId;
        if (event.type === "text" && event.text) text.push(event.text);
        if (event.type === "tool" && event.name) text.push(`[tool ${event.name}]`);
        if (event.type === "error" && event.message) error = event.message;
        if (event.type === "result" && event.isError) error = event.text ?? "the turn ended in an error";
      });
    }
    child.on("close", (code) => {
      finish(code);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(invocation.stdin === "prompt" ? prompt : undefined);
  });
}
