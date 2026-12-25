import { cutText } from '#core/text.mjs';
import {
  ALIVE_UNIT_STATES,
  LIVE_SLOT_STATES,
  STARTUP_GRACE_MS,
} from '#runners/constants.mjs';
import { orchestratorUnit } from '#runners/manifest.mjs';

/** @import { PoolStatus, Probe, RunnerPool, SlotStatus, UnitState } from '#runners/types.d.ts' */

/** The longest untrusted vendor text kept in a status. */
const MAX_VENDOR_TEXT = 500;

/** The status of a pool on a node without the install. */
export const NOT_INSTALLED = {
  state: 'not-installed',
  busy: 0,
  detail: 'run vespiary install runners as root',
};

/** Slot states that hold, or are about to hold, a session. */
const LIVE = new Set(/** @type {readonly string[]} */ (LIVE_SLOT_STATES));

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
 * A slot's status from its unit and its health answer.
 *
 * @param {UnitState} unit - The slot's unit
 * @param {boolean} enabled - Whether the hook may use it
 * @param {Probe | null} probe - Its `/healthz` answer
 * @returns {SlotStatus} The status
 */
export const slotStatus = (unit, enabled, probe) => {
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
 * The pool's status from its orchestrator and its slots.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ unit: UnitState, probe: Probe | null, slots: SlotStatus[],
 * applied: { appliedRestart: number, startedAt: number | null },
 * installed: number, now: number }} seen - What the reconciler saw
 * @returns {PoolStatus} The status
 */
export const poolStatus = (pool, seen) => {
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
