import { readTextFile } from '#core/fs.mjs';
import { CODEX_LOGIN_FLOWS } from '#providers/login-flows.mjs';
import { readLoginOutput } from '#providers/login-output.mjs';

import { ALIVE } from './constants.mjs';

/**
 * @import {
 *   ReconcilerDeps,
 *   RunnerPool,
 *   RunnerSlot,
 *   SlotStatus,
 *   UnitState,
 * } from '../types.d.ts'
 */
/** @import { codexLayout } from './manifest.mjs' */

/**
 * @typedef {object} LoginOutcome
 * @property {boolean | null} signedIn - Whether a sign-in was seen to succeed
 * @property {number | null} signedInAt - When
 * @property {string | null} loginError - Why the last one failed
 * @property {boolean} justSignedIn - Whether it succeeded just now
 */

/** The device-code flow `vespiary runners login` runs for an instance. */
export const CODEX_DEVICE_FLOW = /** @type {NonNullable<
  (typeof CODEX_LOGIN_FLOWS)[number]
>} */ (CODEX_LOGIN_FLOWS.find(flow => flow.method === 'device'));

/**
 * The sign-in of an instance the pool does not use: reset, or about to be.
 *
 * @type {LoginOutcome}
 */
export const SIGNED_OUT = {
  signedIn: false,
  signedInAt: null,
  loginError: null,
  justSignedIn: false,
};

/**
 * What the pairing or sign-in unit printed, or null when nothing. The file
 * stays, as its directory is root's, so an empty one counts as none.
 *
 * @param {string} path - The output file
 * @returns {Promise<string | null>} The output
 */
export const readOutput = async path => {
  const text = await readTextFile(path);

  return text || null;
};

/**
 * What the last sign-in of an instance came to. A finished one's output is
 * emptied, so its device code is on disk only while it can be used.
 *
 * @param {ReconcilerDeps} deps - The files
 * @param {{ slot: RunnerSlot, layout: ReturnType<typeof codexLayout>, unit: UnitState,
 * now: number }} seen - The instance, its sign-in unit and the time
 * @returns {Promise<LoginOutcome>} The outcome
 */
export const settleLogin = async (deps, { slot, layout, unit, now }) => {
  const previous = {
    signedIn: slot.status.signedIn ?? null,
    signedInAt: slot.status.signedInAt ?? null,
    loginError: slot.status.loginError ?? null,
    justSignedIn: false,
  };
  const path = layout.loginOut(slot.n);
  const text = await readOutput(path);

  if (text === null) {
    return previous;
  }

  const output = readLoginOutput(CODEX_DEVICE_FLOW, text);
  const alive = ALIVE.has(unit.activeState);

  // Not while Codex may still write: it would go on at its old offset.
  if (!alive) {
    await deps.files.clear(path);
  }

  if (output.succeeded) {
    return {
      signedIn: true,
      signedInAt: now,
      loginError: null,
      justSignedIn: true,
    };
  }

  if (alive) {
    return previous;
  }

  return {
    ...previous,
    loginError:
      output.failure ?? 'the sign-in ended without success: start it again',
  };
};

/**
 * What an instance's status says about its login: whether it is signed in,
 * whether a running server still needs a restart to use a new login, and
 * why it cannot run while a reset is due.
 *
 * @param {{ pool: RunnerPool, slot: RunnerSlot, unit: UnitState,
 * started: boolean, ready: boolean }} instance - The instance, its server
 * unit, whether this tick started it, and whether it is the pool's yet
 * @param {LoginOutcome} login - Its sign-in
 * @returns {Partial<SlotStatus>} The fields
 */
export const loginFields = (instance, login) => {
  const { pool, slot, unit, started, ready } = instance;
  // A new login is read at start. A running server may be in the middle of
  // turns, so it is never restarted for one: the admin restarts it, with
  // the confirmation that names them.
  const needsRestart =
    !started &&
    ALIVE.has(unit.activeState) &&
    (login.justSignedIn || Boolean(slot.status.needsRestart));
  const resetting = !ready && slot.n <= pool.instances;

  return {
    signedIn: login.signedIn,
    signedInAt: login.signedInAt,
    loginError: login.loginError,
    needsRestart,
    ...(resetting
      ? { detail: 'resetting: the login of a pool that used it before goes' }
      : {}),
  };
};
