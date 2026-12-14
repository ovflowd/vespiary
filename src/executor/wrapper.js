import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { pathExists, readJson, writeFileAtomic, writeJsonAtomic } from "../core/fs.js";
import { createPaths } from "../core/paths.js";
import { getProvider } from "../providers/index.js";
import { createUsageAccumulator } from "../providers/usage.js";
import { processStartTime, signalGroup } from "./proc.js";

/** @import { UsageEntry } from '../providers/types.js' */

export const LAUNCH_FILE = "launch.json";
/** Written by the daemon to stop a job whose processes it may not signal (they run as the agent user). */
export const STOP_FILE = "stop";
/** Holds the setup command once it has succeeded in the job's worktree. */
export const SETUP_MARKER = "setup.done";
const RESULT_TEXT_MAX = 64 * 1024;
const STOP_POLL_MS = 1000;

export const launchSpecSchema = z.strictObject({
  version: z.literal(1),
  jobId: z.string().min(1),
  attempt: z.string().min(1),
  provider: z.string().min(1),
  parser: z.string().min(1),
  model: z.string().nullable(),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  stdin: z.enum(["prompt", "ignore"]),
  timeoutMs: z.number().int().positive(),
  cancelGraceMs: z.number().int().positive().default(10_000),
  // The wrapper runs as the agent user: what it writes must stay readable by the daemon's group.
  shared: z.boolean().default(false),
  setup: z
    .strictObject({
      command: z.string().min(1),
      env: z.array(z.string()),
      timeoutMs: z.number().int().positive(),
    })
    .nullable()
    .default(null),
});

/** @typedef {z.output<typeof launchSpecSchema>} LaunchSpec */

/**
 * @typedef {object} JobStatus
 * @property {string} [attempt]           the launch this status belongs to
 * @property {number | null} exitCode
 * @property {string | null} signal
 * @property {'exit' | 'timeout' | 'cancelled' | 'spawn-error' | 'setup-error'} reason
 * @property {string | null} error
 * @property {boolean} isError            the agent reported a failed run (even with exit code 0)
 * @property {string | null} sessionId
 * @property {string} resultText
 * @property {UsageEntry[]} usage
 * @property {number} startedAt
 * @property {number} finishedAt
 */

const tokenCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * status.json as the daemon reads it: the wrapper runs as the agent's user, so the file is checked rather than
 * trusted, and its text is cut to what the queue stores.
 */
export const jobStatusSchema = z.object({
  attempt: z.string().optional(),
  exitCode: z.number().int().nullable(),
  signal: z.string().max(32).nullable(),
  reason: z.enum(["exit", "timeout", "cancelled", "spawn-error", "setup-error"]),
  error: z
    .string()
    .nullable()
    .transform((text) => text?.slice(0, 2000) ?? null),
  isError: z.boolean(),
  sessionId: z.string().max(200).nullable(),
  resultText: z.string().transform((text) => text.slice(0, RESULT_TEXT_MAX)),
  usage: z
    .array(
      z.object({
        model: z.string().min(1).max(200).nullable(),
        inputTokens: tokenCount,
        outputTokens: tokenCount,
        cacheReadTokens: tokenCount,
        cacheWriteTokens: tokenCount,
        reasoningTokens: tokenCount,
        costUsd: z.number().min(0).nullable(),
      }),
    )
    .max(1000),
  startedAt: z.number(),
  finishedAt: z.number(),
});

/**
 * @typedef {object} PidInfo
 * @property {number} pid              the wrapper (its process group holds nothing else)
 * @property {number | null} startTime
 * @property {string} [attempt]
 * @property {number | null} [agentPid] the agent (leader of its own process group)
 * @property {number | null} [agentStartTime]
 */

/**
 * @typedef {object} ChildExit
 * @property {number | null} code
 * @property {string | null} signal
 * @property {string | null} spawnError
 */

/**
 * `vespiary exec-wrapper --job <id>`: runs one job's agent detached from the daemon. Runs the project's setup command
 * first when the launch asks for it, streams the agent's stdout into `output.jsonl`, parses usage, session and result
 * from it with the provider's parser, and finally writes `status.json` atomically. The daemon only ever reads these
 * files, so it can restart at any time.
 * @param {{ jobId: string, home: string, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<number>} the agent's exit code (1 when it could not run)
 */
export async function runExecWrapper(options) {
  const paths = createPaths(options.home);
  const files = paths.job(options.jobId);
  const raw = await readJson(join(files.dir, LAUNCH_FILE), null);
  const spec = launchSpecSchema.parse(raw);
  if (spec.shared) process.umask(0o007);
  const mode = spec.shared ? 0o660 : 0o600;
  const parser = getProvider(spec.parser);
  const startedAt = Date.now();
  const ownStart = await processStartTime(process.pid);
  /** @type {PidInfo} */
  const pidInfo = { pid: process.pid, startTime: ownStart, attempt: spec.attempt };
  await writeJsonAtomic(files.pidfile, pidInfo, { mode });

  const usage = createUsageAccumulator();
  let sessionId = /** @type {string | null} */ (null);
  let resultText = /** @type {string | null} */ (null);
  let streamText = "";
  let lastError = /** @type {string | null} */ (null);
  let isError = false;

  /** @param {string} line */
  const handleLine = (line) => {
    let event;
    try {
      event = parser.parseOutputLine(line);
    } catch {
      return;
    }
    if (!event) return;
    usage.add(event.usage);
    if (event.sessionId) sessionId = event.sessionId;
    switch (event.type) {
      case "text":
        streamText += event.text ?? "";
        break;
      case "tool":
        streamText = "";
        break;
      case "result":
        if (event.text) resultText = event.text;
        if (event.isError) isError = true;
        break;
      case "error":
        lastError = event.message ?? "error";
        break;
      default:
        break;
    }
  };

  const output = createWriteStream(files.output, { flags: "a", mode });
  // A full disk must not kill the wrapper: it would leave the agent running with nobody to write its status.
  let outputFailed = false;
  output.on("error", (error) => {
    outputFailed = true;
    lastError ??= `could not write ${files.output}: ${error.message}`;
  });
  const stderr = await open(files.stderr, "a", mode);
  let stdin = null;
  if (spec.stdin === "prompt") stdin = await open(files.prompt, "r");
  const childEnv = /** @type {Record<string, string>} */ ({ ...(options.env ?? process.env) });

  /** @type {JobStatus['reason']} */
  let reason = "exit";
  /** @type {import('node:child_process').ChildProcess | null} */
  let current = null;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  /** @param {'timeout' | 'cancelled'} why */
  const stop = (why) => {
    if (reason !== "exit") return;
    reason = why;
    if (!current?.pid) return;
    const pid = current.pid;
    signalGroup(pid, "SIGTERM");
    killTimer = setTimeout(() => signalGroup(pid, "SIGKILL"), spec.cancelGraceMs);
  };
  const onSignal = () => stop("cancelled");
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("SIGHUP", onSignal);
  const stopFile = join(files.dir, STOP_FILE);
  const pollStop = async () => {
    const requested = await pathExists(stopFile);
    if (requested) stop("cancelled");
  };
  const stopPoll = setInterval(() => void pollStop(), STOP_POLL_MS);

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {import('node:child_process').SpawnOptions} spawnOptions
   * @param {(child: import('node:child_process').ChildProcess) => void} [onStart]
   * @returns {Promise<ChildExit>}
   */
  const runChild = (command, args, spawnOptions, onStart) =>
    new Promise((resolve) => {
      let child;
      try {
        child = spawn(command, args, { ...spawnOptions, detached: true });
      } catch (error) {
        resolve({ code: null, signal: null, spawnError: /** @type {Error} */ (error).message });
        return;
      }
      current = child;
      if (reason !== "exit" && child.pid) signalGroup(child.pid, "SIGTERM");
      onStart?.(child);
      child.once("error", (error) => {
        current = null;
        resolve({ code: null, signal: null, spawnError: error.message });
      });
      child.once("close", (code, signal) => {
        current = null;
        resolve({ code, signal, spawnError: null });
      });
    });

  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  let setupError = /** @type {string | null} */ (null);
  if (spec.setup) {
    const setup = spec.setup;
    await stderr.write(`[vespiary] setup: ${setup.command}\n`);
    const setupEnv = Object.fromEntries(Object.entries(childEnv).filter(([name]) => setup.env.includes(name)));
    const setupTimer = setTimeout(() => {
      setupError = `setup command timed out after ${Math.round(setup.timeoutMs / 60_000)} min`;
      if (current?.pid) signalGroup(current.pid, "SIGKILL");
    }, setup.timeoutMs);
    const result = await runChild("/bin/sh", ["-c", setup.command], {
      cwd: spec.cwd,
      env: setupEnv,
      stdio: ["ignore", stderr.fd, stderr.fd],
    });
    clearTimeout(setupTimer);
    if (result.spawnError) setupError = `could not run the setup command: ${result.spawnError}`;
    else if (result.code !== 0) setupError ??= `setup command failed (${result.code ?? result.signal})`;
    if (setupError === null && reason === "exit") {
      await writeFileAtomic(join(files.dir, SETUP_MARKER), setup.command, { mode });
    }
  }

  if (setupError === null && reason === "exit") {
    /** @type {Promise<void> | null} */
    let pidWrite = null;
    let pending = "";
    const timeout = setTimeout(() => stop("timeout"), spec.timeoutMs);
    exit = await runChild(
      spec.command,
      spec.args,
      { cwd: spec.cwd, env: childEnv, stdio: [stdin ? stdin.fd : "ignore", "pipe", stderr.fd] },
      (child) => {
        // Recorded at once: if the wrapper dies, the daemon needs the agent's pid to stop it.
        pidWrite = (async () => {
          const agentPid = child.pid ?? null;
          let agentStartTime = null;
          if (agentPid) agentStartTime = await processStartTime(agentPid);
          await writeJsonAtomic(files.pidfile, { ...pidInfo, agentPid, agentStartTime }, { mode });
        })();
        child.stdout?.on("data", (/** @type {Buffer} */ chunk) => {
          if (!outputFailed) output.write(chunk);
          pending += chunk.toString("utf8");
          let newline = pending.indexOf("\n");
          while (newline !== -1) {
            handleLine(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
            newline = pending.indexOf("\n");
          }
        });
      },
    );
    clearTimeout(timeout);
    if (pending) handleLine(pending);
    await pidWrite;
  }
  clearTimeout(killTimer);
  clearInterval(stopPoll);
  process.off("SIGTERM", onSignal);
  process.off("SIGINT", onSignal);
  process.off("SIGHUP", onSignal);

  await new Promise((resolve) => {
    output.end(resolve);
  });
  await stderr.close();
  await stdin?.close();
  // Run as the agent user, whatever the agent left in scratch may be closed to the daemon that removes it later.
  if (spec.shared) await clearDirectory(files.scratch);

  const result = await readResultFile(files.result);
  const finalText = (resultText ?? streamText).trim();
  if (!result.trim() && finalText) await writeFileAtomic(files.result, `${finalText}\n`, { mode });

  const entries = usage.result().map((entry) => ({ ...entry, model: entry.model ?? spec.model }));
  /** @type {JobStatus['reason']} */
  let finalReason = reason;
  if (setupError !== null && reason === "exit") finalReason = "setup-error";
  else if (exit.spawnError) finalReason = "spawn-error";
  let error = lastError;
  if (finalReason === "setup-error") error = setupError;
  else if (exit.spawnError) error = `could not start ${spec.command}: ${exit.spawnError}`;
  /** @type {JobStatus} */
  const status = {
    attempt: spec.attempt,
    exitCode: exit.code,
    signal: exit.signal,
    reason: finalReason,
    error,
    isError,
    sessionId,
    resultText: (result.trim() || finalText).slice(0, RESULT_TEXT_MAX),
    usage: entries,
    startedAt,
    finishedAt: Date.now(),
  };
  await writeJsonAtomic(files.status, status, { mode });
  return exit.code ?? 1;
}

/** @param {string} path */
async function readResultFile(path) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return "";
    const text = await readFile(path, "utf8");
    return text;
  } catch {
    return "";
  }
}

/** @param {string} dir */
async function clearDirectory(dir) {
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
  }
}
