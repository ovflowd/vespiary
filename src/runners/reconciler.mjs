import { join } from 'node:path';

import { cutText } from '#core/text.mjs';

import { renderOrchestratorEnv, renderSlotEnv } from './claude/units.mjs';
import { reconcileCodexPool } from './codex/reconciler.mjs';
import { sweepCodexInstances } from './codex/reset.mjs';
import {
  ALIVE_UNIT_STATES,
  INACTIVE_UNIT,
  LIVE_SLOT_STATES,
  STARTUP_GRACE_MS,
} from './constants.mjs';
import { createGithubReconciler } from './github/reconcile.mjs';
import { findKind, kindOptions, runnerKind } from './kinds.mjs';
import { orchestratorUnit, runnerLayout, slotUnit } from './manifest.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   CodexManifest,
 *   PoolStatus,
 *   Probe,
 *   ReconcilerDeps,
 *   RunnerManifest,
 *   RunnerPool,
 *   RunnerSlot,
 *   RunnersSettings,
 *   SlotStatus,
 *   UnitState,
 * } from './types.d.ts'
 */

/** The longest untrusted vendor text kept in a status. */
const MAX_VENDOR_TEXT = 500;

/** The status of a pool on a node without the install. */
const NOT_INSTALLED = {
  state: 'not-installed',
  busy: 0,
  detail: 'run vespiary install runners as root',
};

/** Slot states that hold, or are about to hold, a session. */
const LIVE = new Set(/** @type {readonly string[]} */ (LIVE_SLOT_STATES));

/**
 * Advisory Claude Code settings seeded into every session's config. A
 * session gets a writable copy, so they raise the bar, not the boundary.
 */
const SESSION_SETTINGS = `${JSON.stringify(
  {
    permissions: {
      deny: ['Read(//run/credentials/**)', 'Read(//run/vespiary-runners/**)'],
    },
  },
  null,
  2
)}\n`;

/**
 * Cuts vendor text to a bounded string, or null.
 *
 * @param {unknown} value - The value from `/healthz`
 * @returns {string | null} The text
 */
const vendorText = value =>
  typeof value === 'string' && value ? cutText(value, MAX_VENDOR_TEXT) : null;

/**
 * Whether `/healthz` says the process is connected to claude.ai.
 *
 * @param {Probe | null} probe - The answer
 * @returns {boolean | null} The flag, or null when not reported
 */
const connectedOf = probe =>
  typeof probe?.body?.connected === 'boolean' ? probe.body.connected : null;

/**
 * The state a slot is in, from its unit and its health answer.
 *
 * @param {UnitState} unit - The slot's unit
 * @param {{ enabled: boolean, sessions: number | null }} seen - Whether the
 * hook may use it, and how many sessions its `/healthz` reports
 * @returns {string} The state
 */
const slotState = (unit, seen) => {
  switch (unit.activeState) {
    case 'active':
      return seen.sessions === 0 ? 'starting' : 'busy';
    case 'activating':
    case 'reloading':
      return 'starting';
    case 'deactivating':
      return 'stopping';
    case 'failed':
      return 'failed';
    default:
      return seen.enabled ? 'idle' : 'disabled';
  }
};

/**
 * The state of a pool, from its desired state, its orchestrator's unit and
 * health, and how many slots are busy.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ unit: UnitState, healthy: boolean, connected: boolean | null,
 * busy: number, starting: boolean }} seen - What the reconciler saw
 * @returns {string} The state
 */
export const poolState = (pool, seen) => {
  const alive = ALIVE_UNIT_STATES.has(seen.unit.activeState) || seen.busy > 0;

  if (seen.unit.activeState === 'failed') {
    return 'failed';
  }

  if (pool.desired === 'stopped') {
    return alive ? 'stopping' : 'stopped';
  }

  if (pool.desired === 'drained') {
    return alive ? 'draining' : 'drained';
  }

  if (seen.unit.activeState === 'active' && seen.healthy) {
    return seen.connected === false ? 'degraded' : 'running';
  }

  return seen.starting ? 'starting' : 'down';
};

/**
 * Gives an idle slot a fresh MCP token when its last session used the old
 * one: the reset script deletes the file after each session.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, path: string }} target - The
 * slot and its `.claude.json`
 * @returns {Promise<void>}
 */
const rotateToken = async (ctx, deps, { pool, slot, path }) => {
  const url = ctx.url();
  const present = await deps.files.exists(path);

  if (!url || (present && slot.tokenId)) {
    return;
  }

  const scope = `runner:${pool.id}/${slot.n}`;

  await ctx.services.tokens.revokeScope(scope);

  const token = await ctx.services.tokens.create({
    label: `runner ${pool.name}/${slot.n}`,
    role: 'runner',
    scope,
  });
  const config = {
    mcpServers: {
      vespiary: {
        type: 'http',
        url: `${url}/mcp`,
        headers: { Authorization: `Bearer ${token.token}` },
      },
    },
  };

  await deps.files.write(path, `${JSON.stringify(config, null, 2)}\n`, 0o640);
  await ctx.services.runners.setSlotToken(pool.id, slot.n, token.id);
};

/**
 * Takes a slot's MCP access away: the file and its token.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, path: string }} target - The
 * slot and its `.claude.json`
 * @returns {Promise<void>}
 */
const dropToken = async (ctx, deps, { pool, slot, path }) => {
  await deps.files.remove(path);

  if (slot.tokenId) {
    await ctx.services.tokens.revokeScope(`runner:${pool.id}/${slot.n}`);
    await ctx.services.runners.setSlotToken(pool.id, slot.n, null);
  }
};

/**
 * Writes the secret, the orchestrator's flags and each slot's files.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, manifest: RunnerManifest,
 * usable: RunnerSlot[] }} target - The pool, the install and its slots
 * @returns {Promise<void>}
 */
const writeFiles = async (ctx, deps, { pool, manifest, usable }) => {
  const kind = runnerKind(pool.kind);
  const options = kindOptions(pool.kind, pool.options);
  const layout = runnerLayout(manifest);
  const secret = await ctx.services.runners.revealSecret(pool.id);

  if (!kind.orchestratorArgs || !kind.slotArgs) {
    return;
  }

  if (secret) {
    await deps.files.write(layout.secretFile(pool.kind), secret, 0o600);
  }

  const orchestratorArgs = kind.orchestratorArgs({ pool, manifest, options });

  await deps.files.write(
    join(layout.orchestratorDir, `${pool.kind}.env`),
    renderOrchestratorEnv(orchestratorArgs),
    0o640
  );

  for (const slot of usable) {
    const entry = manifest.slots.find(item => item.n === slot.n);
    const dir = layout.slotConfig(slot.n);
    const args = kind.slotArgs({ pool, manifest, options, slot: slot.n });
    const keep = options.keepImages ? 1 : 0;

    await deps.files.write(
      join(dir, 'runner.env'),
      renderSlotEnv(args, entry?.uid ?? 0),
      0o640
    );
    await deps.files.write(
      join(dir, 'reset.env'),
      `KEEP_IMAGES=${keep}\n`,
      0o640
    );
    await deps.files.write(join(dir, 'settings.json'), SESSION_SETTINGS, 0o640);
  }
};

/**
 * Starts, restarts or stops the orchestrator toward the desired state. A
 * failed unit is left alone until an admin starts it again (a restart
 * generation), so a bad secret does not hammer registration.
 *
 * @param {ReconcilerDeps} deps - The driver
 * @param {RunnerPool} pool - The pool
 * @param {{ unit: UnitState, now: number }} seen - The orchestrator's unit
 * and the time
 * @returns {Promise<{ appliedRestart: number, startedAt: number | null }>}
 * What was applied
 */
const driveOrchestrator = async (deps, pool, { unit, now }) => {
  const name = orchestratorUnit(pool.kind);
  const applied = pool.status.appliedRestart ?? 0;

  if (pool.desired !== 'running') {
    if (!['inactive', 'failed', 'deactivating'].includes(unit.activeState)) {
      await deps.driver.stop(name);
    }

    return { appliedRestart: applied, startedAt: null };
  }

  if (pool.restartGeneration > applied) {
    if (unit.activeState === 'failed') {
      await deps.driver.resetFailed(name);
    }

    if (unit.activeState === 'active') {
      await deps.driver.restart(name);
    } else {
      await deps.driver.start(name);
    }

    return { appliedRestart: pool.restartGeneration, startedAt: now };
  }

  if (unit.activeState === 'inactive') {
    await deps.driver.start(name);

    return { appliedRestart: applied, startedAt: now };
  }

  return { appliedRestart: applied, startedAt: pool.status.startedAt ?? null };
};

/**
 * A slot's status from its unit and its health answer.
 *
 * @param {UnitState} unit - The slot's unit
 * @param {boolean} enabled - Whether the hook may use it
 * @param {Probe | null} probe - Its `/healthz` answer
 * @returns {SlotStatus} The status
 */
const slotStatus = (unit, enabled, probe) => {
  const answered = probe?.ok ? probe.body : null;
  const sessions = answered?.active_sessions ?? null;

  return {
    state: slotState(unit, { enabled, sessions }),
    activeState: unit.activeState,
    runnerId: vendorText(answered?.runner_id),
    sessions: sessions ?? 0,
    healthy: Boolean(answered),
  };
};

/**
 * Asks a port for `/healthz` when the unit behind it runs.
 *
 * @param {ReconcilerDeps} deps - The probe
 * @param {UnitState} unit - The unit
 * @param {number | undefined} port - Its health port
 * @returns {Promise<Probe | null>} The answer, or null when it does not run
 */
const probeIfActive = async (deps, unit, port) => {
  if (unit.activeState !== 'active' || port === undefined) {
    return null;
  }

  const probe = await deps.probe(port);

  return probe;
};

/**
 * One slot: stops it when it should not run, manages its MCP token and
 * reads its health.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The driver, files and probe
 * @param {{ pool: RunnerPool, manifest: RunnerManifest, slot: RunnerSlot,
 * unit: UnitState, enabled: boolean }} seen - The slot and what was seen
 * @returns {Promise<SlotStatus>} Its status
 */
const reconcileSlot = async (ctx, deps, seen) => {
  const { pool, manifest, slot, unit, enabled } = seen;
  const path = join(runnerLayout(manifest).slotConfig(slot.n), '.claude.json');
  const idle = unit.activeState === 'inactive' || unit.activeState === 'failed';
  const stop = pool.desired === 'stopped' || slot.desired === 'stopped';

  if (stop && !idle && unit.activeState !== 'deactivating') {
    await deps.driver.stop(slotUnit(slot.n));
  }

  if (!pool.mcpEnabled) {
    await dropToken(ctx, deps, { pool, slot, path });
  } else if (idle && slot.n <= pool.instances) {
    await rotateToken(ctx, deps, { pool, slot, path });
  }

  const entry = manifest.slots.find(item => item.n === slot.n);
  const probe = await probeIfActive(deps, unit, entry?.healthPort);

  return slotStatus(unit, enabled, probe);
};

/**
 * The pool's status from its orchestrator and its slots.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ unit: UnitState, probe: Probe | null, slots: SlotStatus[],
 * applied: { appliedRestart: number, startedAt: number | null },
 * installed: number, now: number }} seen - What the reconciler saw
 * @returns {PoolStatus} The status
 */
const poolStatus = (pool, seen) => {
  const { unit, probe, applied, now } = seen;
  const busy = seen.slots.filter(slot => LIVE.has(slot.state)).length;
  const starting =
    applied.startedAt !== null && now - applied.startedAt < STARTUP_GRACE_MS;
  const state = poolState(pool, {
    unit,
    healthy: probe?.ok ?? false,
    connected: connectedOf(probe),
    busy,
    starting,
  });
  const bad = ['down', 'failed', 'degraded'].includes(state);

  return {
    state,
    unit: orchestratorUnit(pool.kind),
    activeState: unit.activeState,
    busy,
    installed: seen.installed,
    connected: connectedOf(probe),
    lastError: vendorText(probe?.body?.last_error),
    downSince: bad ? (pool.status.downSince ?? now) : null,
    appliedRestart: applied.appliedRestart,
    startedAt: applied.startedAt,
  };
};

/**
 * One pool: files, units, tokens, probes and the stored status.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd, probes and files
 * @param {RunnerPool} pool - The pool
 * @param {RunnerManifest | null} manifest - The install, if any
 * @returns {Promise<void>}
 */
const reconcilePool = async (ctx, deps, pool, manifest) => {
  const { runners } = ctx.services;

  if (!manifest?.kinds.includes(pool.kind)) {
    await runners.recordStatus(pool.id, NOT_INSTALLED, []);

    return;
  }

  const installed = new Set(manifest.slots.map(slot => slot.n));
  const slots = await runners.listSlots(pool.id);
  const known = slots.filter(slot => installed.has(slot.n));
  const usable = known.filter(slot => slot.n <= pool.instances);
  const enabled = usable.filter(
    slot => slot.desired === 'running' && pool.desired === 'running'
  );

  await writeFiles(ctx, deps, { pool, manifest, usable });
  await deps.files.write(
    runnerLayout(manifest).slotsFile,
    enabled.map(slot => `${slot.n}\n`).join(''),
    0o640
  );

  const orchestrator = orchestratorUnit(pool.kind);
  const healthPort = manifest.orchestrator?.healthPort;
  const states = await deps.driver.show([
    orchestrator,
    ...known.map(slot => slotUnit(slot.n)),
  ]);
  /** @type {{ n: number, status: SlotStatus }[]} */
  const slotStatuses = [];

  for (const slot of known) {
    const unit = states.get(slotUnit(slot.n)) ?? INACTIVE_UNIT;
    const status = await reconcileSlot(ctx, deps, {
      pool,
      manifest,
      slot,
      unit,
      enabled: enabled.includes(slot),
    });

    slotStatuses.push({ n: slot.n, status });
  }

  const unit = states.get(orchestrator) ?? INACTIVE_UNIT;
  const now = ctx.clock.now();
  const applied = await driveOrchestrator(deps, pool, { unit, now });
  const probe = await probeIfActive(deps, unit, healthPort);
  const status = poolStatus(pool, {
    unit,
    probe,
    slots: slotStatuses.map(slot => slot.status),
    applied,
    installed: manifest.slots.length,
    now,
  });

  await runners.recordStatus(pool.id, status, slotStatuses);
};

/**
 * Reads a manifest; an unreadable one counts as none, with a warning when a
 * pool of this node needs it.
 *
 * @template T
 * @param {{ warn: (data: object, message: string) => void }} log - The log
 * @param {() => Promise<T | null>} read - Reads it
 * @param {boolean} needed - Whether any pool of this node uses it
 * @returns {Promise<T | null>} The manifest, or null
 */
const readOrWarn = async (log, read, needed) => {
  try {
    const manifest = await read();

    return manifest;
  } catch (error) {
    if (needed) {
      log.warn({ err: error }, 'runner manifest unreadable');
    }

    return null;
  }
};

/**
 * @typedef {{ manifest: RunnerManifest | null,
 * codexManifest: CodexManifest | null, settings: RunnersSettings,
 * ready: Set<number> }} TickInput
 */

/**
 * Reconciles this node's runner pools with systemd every tick: writes the
 * files the units and the hook read, starts and stops units toward the
 * desired state, mints each idle slot's MCP token, probes `/healthz`, and
 * stores the status. The daemon never owns runner processes, so a daemon
 * restart changes nothing for them.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd, probes, files and the manifest
 * @returns {{ tick: () => Promise<void>, satellites: () => Promise<void> }}
 * The reconciler: this node's pools, and the GitHub pools of the satellites
 * whose tunnels it holds
 */
export const createReconciler = (ctx, deps) => {
  const log = ctx.log.child({ component: 'runners' });
  // Codex instances whose reset failed (warned once), and whose reset was
  // started and not seen to end.
  const codexResets = { failed: new Set(), started: new Set() };

  const reconcileGithub = createGithubReconciler(ctx, deps, NOT_INSTALLED);

  /**
   * A Claude pool, from the shared install.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const claude = (pool, { manifest }) =>
    reconcilePool(ctx, deps, pool, manifest);

  /**
   * A Codex pool, from its own install and the instances ready to use.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const codex = (pool, { codexManifest, settings, ready }) =>
    reconcileCodexPool(ctx, deps, {
      pool,
      manifest: codexManifest,
      enabled: settings.codex.enabled,
      ready,
    });

  /**
   * A GitHub Actions pool, from the shared install.
   *
   * @param {RunnerPool} pool - The pool
   * @param {TickInput} seen - What the tick read
   * @returns {Promise<void>}
   */
  const github = (pool, { manifest }) => reconcileGithub.local(pool, manifest);

  /**
   * How each kind's pools are reconciled, by kind id.
   *
   * @type {Record<string, (pool: RunnerPool, seen: TickInput) => Promise<void>>}
   */
  const RECONCILERS = { claude, codex, github };

  /**
   * Reconciles every pool of this node once; one failing pool does not
   * stop the others.
   *
   * @returns {Promise<void>}
   */
  const tick = async () => {
    const pools = await ctx.services.runners.listPools({ nodeId: ctx.nodeId });
    const settings = await ctx.services.settings.get('runners');
    const codexPool =
      pools.find(pool => findKind(pool.kind)?.manifest === 'own') ?? null;
    // Read even with no Codex pool: a removed pool's instances still hold
    // its login until they are reset.
    const codexManifest = await readOrWarn(
      log,
      () => deps.readCodexManifest(settings.codex.manifest),
      codexPool !== null
    );
    /** @type {Set<number>} */
    let ready = new Set();

    if (codexManifest) {
      ready = await sweepCodexInstances(ctx, deps, {
        manifest: codexManifest,
        pool: codexPool,
        ...codexResets,
      });
    }

    if (pools.length === 0) {
      return;
    }

    let manifest = null;

    if (pools.some(pool => findKind(pool.kind)?.manifest === 'shared')) {
      manifest = await readOrWarn(
        log,
        () => deps.readManifest(settings.manifest),
        true
      );
    }

    const seen = { manifest, codexManifest, settings, ready };

    for (const pool of pools) {
      // A kind this Vespiary does not know is left to a member that does.
      if (!Object.hasOwn(RECONCILERS, pool.kind)) {
        continue;
      }

      try {
        await RECONCILERS[pool.kind](pool, seen);
      } catch (error) {
        log.warn({ err: error, pool: pool.name }, 'runner reconcile failed');
      }
    }
  };

  // Satellites' pools have a timer of their own: a slow or unreachable
  // satellite must never hold up this node's pools, alerts or approvals.
  return { tick, satellites: reconcileGithub.satellites };
};
