import { invalid } from "../core/errors.js";
import { writeInvocationFiles } from "../providers/shared.js";
import { usageSince } from "../providers/usage.js";
import { evaluateGuard } from "./guard.js";
import { runHeadlessTurn } from "./headless.js";
import { buildResumePrompt } from "./resume.js";
import { KV } from "./runtime.js";

/** @import { Spawner, TurnResult } from './headless.js' */
/** @import { UsageEntry } from '../providers/types.js' */
/** @import { Runtime } from './runtime.js' */
/** @import { SessionSetup } from './setup.js' */

const TURN_TIMEOUT_MS = 60 * 60_000;
/** Turns whose prompt is already a resume prompt. */
const RESUME_REASONS = new Set(["start", "restart"]);

/**
 * Runs the orchestrator as headless turns: one provider run per wake, resuming the session it saved, batching the
 * events that arrive while a turn runs into the next one.
 * @param {object} deps
 * @param {Runtime} deps.rt
 * @param {SessionSetup} deps.setup
 * @param {Spawner} [deps.spawn]
 * @param {number} deps.wakeDebounceMs
 */
export function createHeadlessDriver({ rt, setup, spawn, wakeDebounceMs }) {
  const { services, nodeId, clock, log } = rt;
  const { paths } = rt.ctx;
  /** @type {string[]} */
  let wakeLines = [];
  /** @type {NodeJS.Timeout | undefined} */
  let wakeTimer;
  /** @type {Promise<TurnResult | null> | null} */
  let turn = null;
  /** @type {AbortController | null} */
  let turnAbort = null;
  let turns = 0;
  /** @type {{ at: number, exitCode: number | null, error: string | null, text: string } | null} */
  let lastTurn = null;

  /** @param {string} providerId */
  const sessionKey = (providerId) => `session:${nodeId}:${providerId}`;

  /** @param {{ reason: string, continued: boolean }} options */
  const resumePrompt = async ({ reason, continued }) => {
    const name = await rt.nodeName();
    return buildResumePrompt({ services, now: clock.now(), reason, nodeName: name, continued });
  };

  /**
   * The session a turn resumes, if any. Sessions live in the account's home, so one saved under another account is
   * dropped; a turn that cannot resume and is not a resume prompt already gets one in front.
   * @param {{ id: string, accountId: string | null } | undefined} saved
   * @param {string} providerId
   * @param {string | null} accountId
   * @param {string} prompt
   * @param {string} reason
   */
  const resumeOrRestart = async (saved, providerId, accountId, prompt, reason) => {
    const sessionId = saved && saved.accountId === accountId ? saved.id : undefined;
    if (saved && !sessionId) await services.kv.delete(KV, sessionKey(providerId));
    if (sessionId || RESUME_REASONS.has(reason)) return { sessionId, text: prompt };
    const preamble = await resumePrompt({ reason: "its previous session could not be resumed", continued: false });
    return { sessionId, text: `${preamble}\n\n${prompt}` };
  };

  /**
   * @param {TurnResult} result
   * @param {{ providerId: string, account: { id: string } | null, resumed: boolean }} turnInfo
   */
  const settle = async (result, { providerId, account, resumed }) => {
    if (!result.error) {
      rt.lastError = null;
      await rt.setState("idle");
      return;
    }
    rt.lastError = result.error;
    log.warn({ error: result.error, exitCode: result.exitCode }, "headless orchestrator turn failed");
    if (resumed && !result.sessionId) {
      // The CLI could not open the saved session, which says nothing about the account: the next turn starts afresh.
      await services.kv.delete(KV, sessionKey(providerId));
    } else if (account) {
      await services.accounts.setError(account.id, result.error);
    }
    await rt.setState("failed", { error: result.error });
  };

  /**
   * @param {string} prompt
   * @param {string} reason
   * @returns {Promise<TurnResult | null>} null: the orchestrator is disabled or stopped, or this node no longer leads,
   *   so no turn ran
   */
  const runTurn = async (prompt, reason) => {
    const current = await services.settings.get("orchestrator");
    if (!current.enabled || rt.manualStop) return null;
    const leading = await rt.stillLeader("running an orchestrator turn");
    if (!leading) return null;
    const saved = await services.kv.get(KV, sessionKey(current.provider));
    const { settings, adapter, account, build, envFor } = await setup.prepare("headless", {
      preferAccount: saved?.accountId,
    });
    if (!adapter.buildHeadlessTurn) throw invalid(`${adapter.label} has no headless mode`);
    const accountId = account?.id ?? null;
    const { sessionId, text } = await resumeOrRestart(saved, adapter.id, accountId, prompt, reason);
    const invocation = adapter.buildHeadlessTurn({ ...build, sessionId, initialPrompt: text });
    await writeInvocationFiles(invocation.files);
    rt.session = {
      provider: adapter.id,
      model: settings.model,
      mode: "headless",
      accountId,
      startedAt: rt.session?.startedAt ?? clock.now(),
      reason: rt.session?.reason ?? reason,
      gated: build.gateCommand !== null,
    };
    turnAbort = new AbortController();
    await rt.setState("working", { reason });
    const result = await runHeadlessTurn({
      invocation: { ...invocation, env: envFor(invocation) },
      parseLine: adapter.parseOutputLine,
      cwd: paths.orchestrator,
      prompt: text,
      timeoutMs: TURN_TIMEOUT_MS,
      signal: turnAbort.signal,
      spawn,
    });
    turnAbort = null;
    turns += 1;
    rt.guard = { ...rt.guard, signature: `turn:${turns}`, lastActivityAt: clock.now(), nudgesInRow: 0 };
    lastTurn = { at: clock.now(), exitCode: result.exitCode, error: result.error, text: result.text };
    const usage = adapter.sessionUsage
      ? turnUsage(result, sessionId, saved)
      : { spent: result.usage, baseline: undefined };
    if (result.sessionId) {
      await services.kv.set(KV, sessionKey(adapter.id), {
        id: result.sessionId,
        accountId,
        ...(usage.baseline && { usage: usage.baseline }),
      });
    }
    await rt.recordUsage(usage.spent, { provider: adapter.id, accountId, model: settings.model });
    await settle(result, { providerId: adapter.id, account, resumed: Boolean(sessionId) });
    return result;
  };

  /**
   * Starts a turn in the background unless one is running; queued wake lines wait for the next.
   * @param {string} prompt
   * @param {string} reason
   */
  const startTurn = (prompt, reason) => {
    if (turn) return false;
    turn = runTurn(prompt, reason)
      .catch(async (error) => {
        rt.lastError = /** @type {Error} */ (error).message;
        log.error({ err: error }, "headless orchestrator turn could not run");
        await rt.setState("failed", { error: rt.lastError }).catch(() => {});
        return null;
      })
      .finally(() => {
        turn = null;
        if (wakeLines.length > 0) scheduleWake();
      });
    return true;
  };

  const flushWake = () => {
    wakeTimer = undefined;
    if (rt.session?.mode !== "headless" || rt.manualStop) {
      wakeLines = [];
      return;
    }
    if (!rt.active || turn || wakeLines.length === 0) return;
    const lines = wakeLines;
    wakeLines = [];
    const prompt = [
      "Vespiary woke you because something changed:",
      ...lines.map((line) => `- ${line}`),
      "Handle it within your loop (requests, finished jobs, approvals, the queue and your board), then end the turn.",
    ].join("\n");
    startTurn(prompt, "event");
  };

  function scheduleWake() {
    if (wakeTimer || !rt.active) return;
    wakeTimer = setTimeout(flushWake, wakeDebounceMs);
    wakeTimer.unref?.();
  }

  /** @param {string} line */
  const wake = (line) => {
    wakeLines.push(line);
    scheduleWake();
  };

  const begin = async () => {
    const current = await services.settings.get("orchestrator");
    const security = await services.settings.get("security");
    const reason = await rt.startReason();
    rt.session = {
      provider: current.provider,
      model: null,
      mode: "headless",
      accountId: null,
      startedAt: clock.now(),
      reason,
      gated: security.gate.enabled,
    };
    rt.launches += 1;
    await services.kv.set(KV, "node", nodeId);
    const previous = await services.kv.get(KV, sessionKey(current.provider));
    const prompt = await resumePrompt({ reason, continued: Boolean(previous) });
    startTurn(prompt, "start");
  };

  /** One guard pass: start the first turn, or let the guard nudge, heartbeat or restart between turns. */
  const tick = async () => {
    if (turn) {
      rt.lastObservation = { ...rt.lastObservation, busy: true };
      return;
    }
    if (!rt.session) {
      await begin();
      return;
    }
    const session = rt.session;
    const settings = await services.settings.get("orchestrator");
    const messaging = await services.settings.get("messaging");
    const pending = await rt.gatherPending();
    const result = evaluateGuard({
      now: clock.now(),
      state: rt.guard,
      observation: { alive: true, busy: false, dialog: false, signature: `turn:${turns}` },
      pending,
      settings: settings.guard,
      dialogAlertMs: messaging.approvals.timeoutSec * 1000,
    });
    rt.guard = result.state;
    rt.observe(result.idleMs, result.pending, { busy: false, dialog: false });
    for (const action of result.actions) {
      if (action.type === "alert") {
        await rt.alert(action.kind, action.level, action.text);
      } else if (action.type === "restart") {
        await services.kv.delete(KV, sessionKey(session.provider));
        await rt.logRestart(action.reason, "guard");
        const prompt = await resumePrompt({
          reason: `the guard started a fresh session (${action.reason})`,
          continued: false,
        });
        startTurn(prompt, "restart");
      } else {
        if (action.type === "nudge") rt.decidedApprovals.clear();
        startTurn(action.text, action.type);
        await rt.logNudge({
          reason: action.type === "nudge" ? "work" : "heartbeat",
          jobIds: action.type === "nudge" ? action.jobIds : [],
        });
      }
    }
    if (!turn) await rt.setState(result.status === "working" ? "idle" : result.status);
  };

  return {
    tick,
    wake,
    startTurn,
    /** Aborts a running turn and waits for it to end. */
    async abort() {
      turnAbort?.abort();
      const pending = turn;
      if (pending) await pending;
    },
    /** Daemon shutdown or leadership loss: no more wakes, and a running turn is told to stop. */
    halt() {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
      turnAbort?.abort();
    },
    get running() {
      return turn !== null;
    },
    get lastTurn() {
      return lastTurn;
    },
  };
}

/**
 * A turn's own spend for a provider whose reports carry the whole session's totals: the difference from the totals
 * saved with the session it resumed. A turn that ended up in another session started from zero, and a turn that
 * reported nothing keeps the old baseline.
 * @param {TurnResult} result
 * @param {string | undefined} resumedId
 * @param {{ id: string, usage?: UsageEntry[] } | undefined} saved
 * @returns {{ spent: UsageEntry[], baseline: UsageEntry[] }}
 */
function turnUsage(result, resumedId, saved) {
  const baseline = resumedId && result.sessionId === resumedId ? (saved?.usage ?? []) : [];
  return {
    spent: usageSince(baseline, result.usage),
    baseline: result.usage.length > 0 ? result.usage : baseline,
  };
}

/** @typedef {ReturnType<typeof createHeadlessDriver>} HeadlessDriver */
