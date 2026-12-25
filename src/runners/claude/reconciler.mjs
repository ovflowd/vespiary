import { join } from 'node:path';

import {
  NOT_INSTALLED,
  slotStatus,
  poolStatus,
} from '#runners/claude/status.mjs';
import {
  renderOrchestratorEnv,
  renderSlotEnv,
} from '#runners/claude/units.mjs';
import { INACTIVE_UNIT } from '#runners/constants.mjs';
import { kindOptions, runnerKind } from '#runners/kinds.mjs';
import {
  orchestratorUnit,
  runnerLayout,
  slotUnit,
} from '#runners/manifest.mjs';
import { rotateToken, dropToken } from '#runners/slot-token.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Probe, ReconcilerDeps, RunnerManifest, RunnerPool, RunnerSlot, SlotStatus, UnitState } from '#runners/types.d.ts' */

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
 * One pool: files, units, tokens, probes and the stored status.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd, probes and files
 * @param {RunnerPool} pool - The pool
 * @param {RunnerManifest | null} manifest - The install, if any
 * @returns {Promise<void>}
 */
export const reconcilePool = async (ctx, deps, pool, manifest) => {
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
