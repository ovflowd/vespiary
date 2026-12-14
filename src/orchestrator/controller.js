import { setTimeout as sleep } from "node:timers/promises";

import { conflict, unavailable } from "../core/errors.js";
import { localUrl } from "../core/net.js";
import { every } from "../core/schedule.js";
import { getProvider as defaultGetProvider } from "../providers/index.js";
import { initialGuardState } from "./guard.js";
import { createHeadlessDriver } from "./headless-driver.js";
import { LAUNCHER_PATH } from "./launch.js";
import { adminLine, HEARTBEAT_TEXT, nudgeText, ownerChatLine } from "./messages.js";
import { createRuntime, KV } from "./runtime.js";
import { createSessionSetup } from "./setup.js";
import { createTmuxDriver } from "./tmux-driver.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { ProviderAdapter } from '../providers/types.js' */
/** @import { Tmux } from './tmux.js' */
/** @import { Spawner } from './headless.js' */
/** @import { VespiaryEvent } from '../core/events.js' */

const ORCHESTRATOR_ACTOR = "token:orchestrator";
const TICK_MS = 10_000;
const TYPE_DELAY_MS = 800;
const WAKE_DEBOUNCE_MS = 3000;
const FINISHED_JOB_EVENTS = new Set(["job.succeeded", "job.failed", "job.parked", "job.cancelled"]);
const DISABLED = "the orchestrator is disabled in the settings (orchestrator.enabled); enable it first";
const STOPPED = "the orchestrator was stopped by hand; start it first (vespiary orchestrator start)";

/**
 * @typedef {object} OrchestratorDeps
 * @property {ModuleContext} ctx
 * @property {Tmux} tmux
 * @property {(id: string) => ProviderAdapter} [getProvider]
 * @property {Spawner} [spawn]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {number} [tickMs]          0: no timer (tests call `tick`)
 * @property {number} [typeDelayMs]
 * @property {number} [wakeDebounceMs]
 * @property {string} [apiUrl]          base URL agents use for REST and MCP (default: from `listen`)
 * @property {string} [nodePath]
 * @property {string} [launcherPath]
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * The orchestrator controller: runs the selected provider in tmux (or as headless turns), keeps it awake with the
 * guard policy, types the owner's chat messages in, and hands over on failover with a resume prompt. The tmux and
 * headless drivers do the session work; this composes them, follows events and settings, and serves the API.
 * @param {OrchestratorDeps} deps
 */
export function createOrchestrator(deps) {
  const { ctx, tmux } = deps;
  const getProvider = deps.getProvider ?? defaultGetProvider;
  const rt = createRuntime({ ctx, getProvider });
  const { services, nodeId, clock, log } = rt;
  const setup = createSessionSetup({
    ctx,
    getProvider,
    apiUrl: deps.apiUrl ?? ctx.url() ?? localUrl(ctx.config.listen.host, ctx.config.listen.port),
    env: deps.env ?? process.env,
  });
  const tmuxDriver = createTmuxDriver({
    rt,
    setup,
    tmux,
    sleep: deps.sleep ?? sleep,
    typeDelayMs: deps.typeDelayMs ?? TYPE_DELAY_MS,
    nodePath: deps.nodePath ?? process.execPath,
    launcherPath: deps.launcherPath ?? LAUNCHER_PATH,
  });
  const headless = createHeadlessDriver({
    rt,
    setup,
    spawn: deps.spawn,
    wakeDebounceMs: deps.wakeDebounceMs ?? WAKE_DEBOUNCE_MS,
  });
  const tickMs = deps.tickMs ?? TICK_MS;

  /** @type {(() => void)[]} */
  let unsubscribers = [];
  /** @type {NodeJS.Timeout | undefined} */
  let timer;

  const stopCurrent = async () => {
    if (rt.session?.mode === "headless" || headless.running) await headless.abort();
    await tmuxDriver.kill();
    rt.session = null;
  };

  /** One guard pass. Public so tests drive it with a manual clock. */
  const tick = () =>
    rt.serial(async () => {
      if (!rt.active) return;
      const settings = await services.settings.get("orchestrator");
      if (!settings.enabled || rt.manualStop) {
        const leftover = await tmux.paneState();
        if (rt.session || headless.running || leftover) await stopCurrent();
        await rt.setState("stopped", { reason: rt.manualStop ? "stopped by a human" : "disabled in the settings" });
        return;
      }
      if (settings.mode === "headless") await headless.tick();
      else await tmuxDriver.tick();
      await rt.saveGuard();
    });

  /** @param {unknown} error */
  const tickFailed = (error) => {
    log.error({ err: error }, "orchestrator tick failed");
  };

  /** @param {VespiaryEvent} event */
  const onRequestPosted = async (event) => {
    const data = event.data;
    if (data.source !== "chat" || typeof data.personId !== "string" || typeof data.requestId !== "string") {
      if (typeof data.requestId === "string") headless.wake(`new request ${data.requestId} from ${String(data.from)}`);
      return;
    }
    const person = await services.people.get(data.personId).catch(() => null);
    const request = await services.requests.get(data.requestId);
    if (!person?.roles.includes("owner")) {
      headless.wake(`new request ${request.id} from ${request.fromLabel}`);
      return;
    }
    const messaging = await services.settings.get("messaging");
    const channel = messaging.channels.find((candidate) => candidate.id === request.channelId);
    const line = ownerChatLine({
      requestId: request.id,
      name: person.name,
      platform: channel?.platform ?? "chat",
      dm: request.chatKind === "dm",
      text: request.text,
    });
    const settings = await services.settings.get("orchestrator");
    if (settings.mode === "headless") {
      headless.wake(line);
      return;
    }
    await rt.serial(async () => {
      if (!rt.active || !rt.session) return;
      const alive = await tmux.hasSession();
      if (!alive) return;
      const typed = await tmuxDriver.typeLine(line);
      log.info(
        { requestId: request.id, typed },
        typed ? "owner message typed in" : "dialog open: owner message left as a request",
      );
    });
  };

  /** @param {VespiaryEvent} event */
  const onApproval = async (event) => {
    if (event.data.kind === "gate" || typeof event.data.ref !== "string") return;
    const approval = await services.approvals.get(event.data.ref);
    if (approval.requestedBy !== ORCHESTRATOR_ACTOR) return;
    rt.decidedApprovals.set(approval.ref, {
      ref: approval.ref,
      state: approval.state,
      summary: approval.summary,
      at: clock.now(),
    });
    headless.wake(`approval ${approval.ref} ${approval.state}: ${approval.summary}`);
  };

  /** @param {VespiaryEvent} event */
  const onJobFinished = (event) => {
    if (!FINISHED_JOB_EVENTS.has(event.type)) return;
    const id = typeof event.data.jobId === "string" ? event.data.jobId : event.subjectId;
    headless.wake(`job ${id} ${event.type.slice(4)}`);
  };

  /** @param {VespiaryEvent} event */
  const onSettings = (event) => {
    const section = event.data.section;
    if (!["orchestrator", "providers", "instance", "swarm", "messaging"].includes(String(section))) return;
    rt.serial(async () => {
      if (!rt.active) return;
      const settings = await services.settings.get("orchestrator");
      await setup.refreshInstructions().catch((error) => {
        log.warn({ err: error }, "could not refresh the orchestrator instructions");
      });
      const session = rt.session;
      if (!session) return;
      if (!settings.enabled) {
        await stopCurrent();
        await rt.setState("stopped", { reason: "disabled in the settings" });
        return;
      }
      const changed =
        settings.provider !== session.provider ||
        settings.mode !== session.mode ||
        (session.reason !== "adopted a running session" && settings.model !== session.model);
      if (!changed) return;
      const providerChanged = settings.provider !== session.provider;
      await stopCurrent();
      await rt.logRestart("settings changed", String(event.data.by ?? "settings"));
      if (settings.mode === "tmux") {
        await tmuxDriver.launch({
          reason: "its provider, model or mode changed in the settings",
          resume: !providerChanged,
        });
      }
    }).catch((error) => {
      log.error({ err: error }, "could not apply orchestrator settings");
    });
  };

  /** @param {(event: VespiaryEvent) => unknown} handler */
  const guarded = (handler) => (/** @type {VespiaryEvent} */ event) => {
    if (!rt.active) return;
    Promise.resolve(handler(event)).catch((error) => {
      log.warn({ err: error, type: event.type }, "orchestrator event handler failed");
    });
  };

  const ensureActive = () => {
    if (!rt.active) throw unavailable("the orchestrator runs on the cluster leader; this node is not running it");
  };

  /** @param {boolean} manualStop */
  const setManualStop = async (manualStop) => {
    rt.manualStop = manualStop;
    await services.kv.set(KV, "manualStop", manualStop);
  };

  const status = async () => {
    const settings = await services.settings.get("orchestrator");
    const { session, lastObservation, guard } = rt;
    const lastTurn = headless.lastTurn;
    return {
      state: rt.state,
      since: rt.stateSince,
      active: rt.active,
      leader: ctx.isLeader(),
      node: nodeId,
      enabled: settings.enabled,
      stoppedManually: rt.manualStop,
      provider: session?.provider ?? settings.provider,
      model: session ? session.model : settings.model,
      mode: session?.mode ?? settings.mode,
      session: session ? { ...session } : null,
      busy: lastObservation.busy,
      dialog: lastObservation.dialog,
      idleSec: Math.round(lastObservation.idleMs / 1000),
      pending: lastObservation.pending,
      lastNudgeAt: guard.lastNudgeAt || null,
      lastHeartbeatAt: guard.lastHeartbeatAt || null,
      lastRestartAt: guard.lastRestartAt || null,
      nudgesInRow: guard.nudgesInRow,
      error: rt.lastError,
      ...(lastTurn ? { lastTurn: { at: lastTurn.at, exitCode: lastTurn.exitCode, error: lastTurn.error } } : {}),
      attach: { socket: tmux.socket, session: tmux.session },
    };
  };

  return {
    async start() {
      if (rt.active) return;
      rt.active = true;
      const saved = await services.kv.get(KV, "guard");
      if (saved) {
        rt.guard = {
          ...initialGuardState(clock.now()),
          ...saved,
          signature: null,
          selfTyped: false,
          lastActivityAt: clock.now(),
        };
      }
      const stoppedFlag = await services.kv.get(KV, "manualStop");
      rt.manualStop = Boolean(stoppedFlag);
      unsubscribers = [
        ctx.events.on("request.posted", guarded(onRequestPosted)),
        ctx.events.on("approval.decided", guarded(onApproval)),
        ctx.events.on("approval.expired", guarded(onApproval)),
        ctx.events.on("job.*", guarded(onJobFinished)),
        ctx.events.on("settings.changed", guarded(onSettings)),
      ];
      if (tickMs > 0) {
        timer = every(tickMs, tick, tickFailed);
        tick().catch(tickFailed);
      }
    },

    /**
     * Leadership lost: stop this node's session so two orchestrators never run. Daemon shutdown while still leader:
     * leave the tmux session running; the next start adopts it.
     */
    async stop() {
      if (!rt.active) return;
      rt.active = false;
      clearInterval(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      unsubscribers = [];
      headless.halt();
      const keepSession = ctx.isLeader() && rt.session?.mode !== "headless";
      await rt.serial(async () => {
        if (!keepSession) await tmuxDriver.kill();
      });
      await rt.saveGuard().catch(() => {});
      rt.session = null;
      rt.state = "stopped";
    },

    tick,
    status,

    /** @param {{ by: string }} actor */
    async startSession(actor) {
      ensureActive();
      const settings = await services.settings.get("orchestrator");
      if (!settings.enabled) throw conflict(DISABLED);
      await setManualStop(false);
      await rt.serial(async () => {
        if (settings.mode === "headless") return;
        const alive = await tmux.hasSession();
        if (alive) return;
        tmuxDriver.resetBackoff();
        await tmuxDriver.launch({ reason: `${actor.by} started it`, resume: true });
      });
      if (settings.mode === "headless") await tick();
      return status();
    },

    /** @param {{ by: string }} actor */
    async stopSession(actor) {
      ensureActive();
      await setManualStop(true);
      await rt.serial(async () => {
        await stopCurrent();
        await rt.setState("stopped", { reason: `stopped by ${actor.by}` });
      });
      return status();
    },

    /** @param {{ by: string }} actor */
    async restart(actor) {
      ensureActive();
      const settings = await services.settings.get("orchestrator");
      if (!settings.enabled) throw conflict(DISABLED);
      await setManualStop(false);
      await rt.serial(async () => {
        await stopCurrent();
        await rt.logRestart("manual", actor.by);
        rt.guard = { ...rt.guard, lastRestartAt: clock.now() };
        if (settings.mode === "tmux") await tmuxDriver.launch({ reason: `${actor.by} restarted it`, resume: true });
      });
      if (settings.mode === "headless") await tick();
      return status();
    },

    /**
     * Wakes the orchestrator now: with `text`, that line (marked as from this admin); without, the standard nudge
     * for the waiting work, or a heartbeat when nothing waits. Refused while it is disabled or stopped, so a nudge
     * never starts an agent the owner switched off.
     * @param {{ by: string, text?: string }} options
     */
    async nudge({ by, text }) {
      ensureActive();
      const settings = await services.settings.get("orchestrator");
      if (!settings.enabled) throw conflict(DISABLED);
      if (rt.manualStop) throw conflict(STOPPED);
      const pending = await rt.gatherPending();
      const hasWork = pending.requests.length + pending.jobs.length + pending.approvals.length > 0;
      const line = text ? adminLine(by, text) : hasWork ? nudgeText(pending) : HEARTBEAT_TEXT;
      if (settings.mode === "headless") {
        if (!headless.startTurn(line, "manual")) headless.wake(line);
      } else {
        const typed = await rt.serial(async () => {
          const alive = await tmux.hasSession();
          if (!alive) throw conflict("the orchestrator session is not running");
          return tmuxDriver.typeLine(line);
        });
        if (!typed) {
          throw conflict(
            "a dialog is open in the orchestrator's session; answer it first (vespiary orchestrator attach)",
          );
        }
      }
      await rt.logNudge({ reason: text ? "message" : "manual", by });
      return { ok: true };
    },

    /**
     * The session's terminal (tmux) or the last turn's text (headless); once a tmux session has ended, what it showed
     * when it exited.
     * @param {{ lines?: number }} [options]
     */
    async pane(options = {}) {
      ensureActive();
      const settings = await services.settings.get("orchestrator");
      if (settings.mode === "headless") return { text: headless.lastTurn?.text ?? "", mode: "headless" };
      const state = await tmux.paneState();
      if (!state) return { text: tmuxDriver.exitText(), mode: "tmux" };
      const text = await tmux.capture({ lines: options.lines ?? 200 });
      return { text, mode: "tmux" };
    },
  };
}

/** @typedef {ReturnType<typeof createOrchestrator>} Orchestrator */
