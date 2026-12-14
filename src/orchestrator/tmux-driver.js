import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { unavailable } from "../core/errors.js";
import { writeJsonAtomic } from "../core/fs.js";
import { writeInvocationFiles } from "../providers/shared.js";
import { evaluateGuard, initialGuardState, markTyped } from "./guard.js";
import { classifyPane, paneSignature } from "./pane.js";
import { buildResumePrompt } from "./resume.js";
import { KV } from "./runtime.js";
import { readTranscriptUsage, startCursor, transcriptDir } from "./transcripts.js";

/** @import { ProviderAdapter } from '../providers/types.js' */
/** @import { Tmux } from './tmux.js' */
/** @import { GuardAction } from './guard.js' */
/** @import { Runtime } from './runtime.js' */
/** @import { SessionSetup } from './setup.js' */
/** @import { TranscriptCursor } from './transcripts.js' */

const QUICK_EXIT_MS = 60_000;
const START_BACKOFF_MS = [0, 30_000, 60_000, 120_000, 300_000, 600_000];
const PANE_LINES = 60;
const EXIT_LINES = 30;
const NO_HINTS = { busy: [], ready: [], dialog: [] };

/**
 * Why a session that exited right after it started failed: its exit status and the last lines it printed, which tmux
 * keeps (remain-on-exit) until the controller has read them.
 * @param {number | null} exitStatus
 * @param {string} text
 */
function describeQuickExit(exitStatus, text) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Pane is dead"));
  const status = exitStatus === null ? "" : ` with status ${exitStatus}`;
  const output = lines.slice(-3).join(" | ").slice(-400);
  return `the session exited right after it started${status}${output ? `: ${output}` : ""}`;
}

/**
 * Runs the orchestrator's interactive CLI in tmux: launches it, types into it, watches its pane with the guard,
 * relaunches it when it ends, and counts its tokens from the CLI's transcripts.
 * @param {object} deps
 * @param {Runtime} deps.rt
 * @param {SessionSetup} deps.setup
 * @param {Tmux} deps.tmux
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {number} deps.typeDelayMs
 * @param {string} deps.nodePath
 * @param {string} deps.launcherPath
 */
export function createTmuxDriver({ rt, setup, tmux, sleep, typeDelayMs, nodePath, launcherPath }) {
  const { services, nodeId, clock, log } = rt;
  const { paths } = rt.ctx;
  const usageKey = `transcripts:${nodeId}`;
  let quickExits = 0;
  let nextStartAt = 0;
  let exitText = "";
  /** @type {{ provider: string, accountId: string | null, parseLine: ProviderAdapter['parseOutputLine'], cursor: TranscriptCursor } | null} */
  let usage = null;

  /** @param {string} providerId */
  const startedKey = (providerId) => `started:${nodeId}:${providerId}`;

  const saveCursor = async () => {
    if (!usage) return;
    await services.kv.set(KV, usageKey, { ...usage.cursor, provider: usage.provider, accountId: usage.accountId });
  };

  const collectUsage = async () => {
    if (!usage) return;
    try {
      const read = await readTranscriptUsage(usage.cursor, usage.parseLine);
      if (JSON.stringify(read.cursor) === JSON.stringify(usage.cursor)) return;
      usage.cursor = read.cursor;
      await rt.recordUsage(read.entries, { provider: usage.provider, accountId: usage.accountId, model: null });
      await saveCursor();
    } catch (error) {
      log.warn({ err: error }, "could not read the orchestrator's transcripts for its usage");
    }
  };

  /**
   * @param {{ reason: string, resume: boolean }} options
   */
  const launch = async ({ reason, resume }) => {
    const leading = await rt.stillLeader("starting the orchestrator session");
    if (!leading) throw unavailable("this node no longer leads the cluster");
    const current = await services.settings.get("orchestrator");
    const started = await services.kv.get(KV, startedKey(current.provider));
    const { settings, adapter, account, build, envFor } = await setup.prepare("tmux", {
      preferAccount: started?.accountId,
    });
    const accountId = account?.id ?? null;
    // The CLI keeps its conversations in the account's home, so one made under another account cannot continue.
    const continued = resume && Boolean(started) && started.accountId === accountId;
    const name = await rt.nodeName();
    const prompt = await buildResumePrompt({ services, now: clock.now(), reason, nodeName: name, continued });
    const invocation = adapter.buildInteractive({ ...build, initialPrompt: prompt, resume: continued });
    await writeInvocationFiles(invocation.files);
    const env = envFor(invocation);
    const envFile = join(paths.run, `orchestrator-${randomBytes(8).toString("hex")}.env.json`);
    await writeJsonAtomic(envFile, env, { mode: 0o600 });
    const dir = transcriptDir(adapter.id, env, paths.orchestrator);
    let cursor = null;
    if (dir) cursor = await startCursor(dir);
    await tmux.newSession({
      cwd: paths.orchestrator,
      argv: [nodePath, launcherPath, envFile, invocation.command, ...invocation.args],
    });
    const gated = build.gateCommand !== null;
    await services.kv.set(KV, startedKey(adapter.id), { accountId, gated });
    await services.kv.set(KV, "node", nodeId);
    usage = cursor ? { provider: adapter.id, accountId, parseLine: adapter.parseOutputLine, cursor } : null;
    await saveCursor();
    rt.launches += 1;
    rt.session = {
      provider: adapter.id,
      model: settings.model,
      mode: "tmux",
      accountId,
      startedAt: clock.now(),
      reason,
      gated,
    };
    rt.guard = { ...initialGuardState(clock.now()), lastRestartAt: rt.guard.lastRestartAt, alerts: rt.guard.alerts };
    rt.lastError = null;
    exitText = "";
    log.info({ provider: adapter.id, reason, continued }, "orchestrator session started");
    await rt.setState("starting", { reason });
  };

  /** A session this node finds running after a daemon restart: keep counting its usage where the last run stopped. */
  const adopt = async () => {
    const settings = await services.settings.get("orchestrator");
    const started = await services.kv.get(KV, startedKey(settings.provider));
    rt.session = {
      provider: settings.provider,
      model: settings.model,
      mode: "tmux",
      accountId: null,
      startedAt: clock.now(),
      reason: "adopted a running session",
      // Without a record of its start the session is not known to have the gate: with the gate on, it is restarted.
      gated: started?.gated === true,
    };
    const saved = await services.kv.get(KV, usageKey);
    if (saved?.provider === settings.provider) {
      const { provider, accountId, ...cursor } = saved;
      rt.session.accountId = accountId;
      usage = { provider, accountId, parseLine: rt.getProvider(provider).parseOutputLine, cursor };
    }
    log.info("adopted the running orchestrator session");
  };

  /**
   * Types one line and presses Enter, unless a dialog is (or becomes) visible: a keypress could answer it.
   * @param {string} line
   * @returns {Promise<boolean>}
   */
  const typeLine = async (line) => {
    const hints = rt.session ? rt.getProvider(rt.session.provider).paneHints : NO_HINTS;
    const before = await tmux.capture({ lines: PANE_LINES });
    if (classifyPane(before, hints).dialog) return false;
    const leading = await rt.stillLeader("typing into the orchestrator");
    if (!leading) return false;
    await tmux.sendKeys("C-u");
    await tmux.sendLiteral(line);
    await sleep(typeDelayMs);
    const typed = await tmux.capture({ lines: PANE_LINES });
    if (classifyPane(typed, hints).dialog) return false;
    await tmux.sendKeys("Enter");
    await sleep(typeDelayMs);
    let after = null;
    try {
      after = await tmux.capture({ lines: PANE_LINES });
    } catch {
      after = null;
    }
    rt.guard = markTyped(rt.guard, after === null ? null : paneSignature(after));
    return true;
  };

  /** @param {GuardAction} action */
  const perform = async (action) => {
    if (action.type === "alert") {
      await rt.alert(action.kind, action.level, action.text);
      return;
    }
    if (action.type === "restart") {
      await kill();
      await rt.logRestart(action.reason, "guard");
      await launch({ reason: `the guard restarted it (${action.reason})`, resume: true });
      return;
    }
    const typed = await typeLine(action.text);
    if (!typed) return;
    if (action.type === "nudge") rt.decidedApprovals.clear();
    await rt.logNudge({
      reason: action.type === "nudge" ? "work" : "heartbeat",
      jobIds: action.type === "nudge" ? action.jobIds : [],
    });
  };

  /** @param {string} reason */
  const autoStart = async (reason) => {
    const now = clock.now();
    if (now < nextStartAt) return;
    try {
      await launch({ reason, resume: true });
      nextStartAt = 0;
    } catch (error) {
      rt.lastError = /** @type {Error} */ (error).message;
      quickExits += 1;
      nextStartAt = now + (START_BACKOFF_MS[Math.min(quickExits, START_BACKOFF_MS.length - 1)] ?? 0);
      log.error({ err: error }, "could not start the orchestrator");
      await rt.setState("failed", { error: rt.lastError });
      if (quickExits === 3) {
        await rt.alert("orchestrator.failed", "error", `The orchestrator does not start: ${rt.lastError}`);
      }
    }
  };

  /** @param {number | null} exitStatus */
  const ended = async (exitStatus) => {
    const session = rt.session;
    if (session && clock.now() - session.startedAt < QUICK_EXIT_MS) {
      quickExits += 1;
      nextStartAt = clock.now() + (START_BACKOFF_MS[Math.min(quickExits, START_BACKOFF_MS.length - 1)] ?? 0);
      rt.lastError = describeQuickExit(exitStatus, exitText);
      await rt.setState("failed", { error: rt.lastError });
      if (quickExits === 3) {
        await rt.alert(
          "orchestrator.failed",
          "error",
          `The orchestrator exits right after starting (3 times in a row): ${rt.lastError}. Check the provider CLI and its login: vespiary orchestrator status, vespiary doctor.`,
        );
      }
    } else if (session) {
      quickExits = 0;
      log.info({ exitStatus }, "the orchestrator session ended");
    }
    rt.session = null;
    usage = null;
    const reason = await rt.startReason();
    await autoStart(reason);
  };

  /** One guard pass over the pane. */
  const tick = async () => {
    const pane = await tmux.paneState();
    if (!pane || pane.dead) {
      await collectUsage();
      if (pane) {
        exitText = await tmux.capture({ lines: EXIT_LINES }).catch(() => "");
        await tmux.killSession();
      }
      await ended(pane?.exitStatus ?? null);
      return;
    }
    const settings = await services.settings.get("orchestrator");
    const messaging = await services.settings.get("messaging");
    if (!rt.session) await adopt();
    const session = /** @type {NonNullable<typeof rt.session>} */ (rt.session);
    const security = await services.settings.get("security");
    if (session.gated !== security.gate.enabled) {
      await kill();
      await rt.logRestart("the gate was switched on or off", "settings");
      await launch({ reason: "the gate was switched on or off in the settings", resume: true });
      return;
    }
    if (clock.now() - session.startedAt >= QUICK_EXIT_MS) quickExits = 0;
    await collectUsage();
    const text = await tmux.capture({ lines: PANE_LINES });
    const view = classifyPane(text, rt.getProvider(session.provider).paneHints);
    const pending = await rt.gatherPending();
    const result = evaluateGuard({
      now: clock.now(),
      state: rt.guard,
      observation: { alive: true, busy: view.busy, dialog: view.dialog, signature: paneSignature(text) },
      pending,
      settings: settings.guard,
      dialogAlertMs: messaging.approvals.timeoutSec * 1000,
    });
    rt.guard = result.state;
    rt.observe(result.idleMs, result.pending, { busy: view.busy, dialog: view.dialog });
    for (const action of result.actions) await perform(action);
    if (!result.actions.some((action) => action.type === "restart")) {
      const starting = rt.state === "starting" && !view.busy && !view.ready && result.idleMs < 30_000;
      await rt.setState(starting ? "starting" : result.status);
    }
  };

  const kill = async () => {
    await collectUsage();
    await tmux.killSession();
    usage = null;
  };

  return {
    launch,
    tick,
    typeLine,
    kill,
    resetBackoff() {
      nextStartAt = 0;
      quickExits = 0;
    },
    /** What the last session showed when it exited, for `pane` once tmux has let it go. */
    exitText: () => exitText,
  };
}

/** @typedef {ReturnType<typeof createTmuxDriver>} TmuxDriver */
