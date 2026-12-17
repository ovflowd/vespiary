import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { conflict, invalid, unavailable } from '#core/errors.mjs';
import { isNotFound, readTextFile } from '#core/fs.mjs';
import { readLoginOutput } from '#providers/login-output.mjs';

import { kindOptions } from '../kinds.mjs';
import {
  ALIVE,
  LOGIN_CODE_TTL_MS,
  LOGIN_POLL_MS,
  LOGIN_SHOW_TIMEOUT_MS,
  PAIR_TIMEOUT_MS,
} from './constants.mjs';
import { CODEX_DEVICE_FLOW } from './login-state.mjs';
import {
  codexLayout,
  codexLoginUnit,
  codexPairUnit,
  codexUnit,
} from './manifest.mjs';
import { instanceOwner } from './reset.mjs';
import { readPairOutput } from './status.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ReconcilerDeps, RunnerPool, RunnerSlot } from '../types.d.ts' */

/**
 * The instances a pairing code is being asked for, as `<pool id>/<n>`. One
 * at a time each, so two admins never race for, or both see, one code.
 *
 * @type {Set<string>}
 */
const pairing = new Set();

/**
 * @typedef {object} CodexTarget
 * @property {RunnerPool} pool - The pool
 * @property {RunnerSlot} slot - The instance
 * @property {ReturnType<typeof codexLayout>} layout - Its install's paths
 */

/**
 * @typedef {object} LoginView
 * @property {'none' | 'starting' | 'waiting_for_user' | 'done' | 'failed'}
 * state - Where the sign-in is
 * @property {string | null} url - The link to open, while waiting
 * @property {string | null} userCode - The device code, while waiting
 * @property {number | null} expiresAt - When the code expires
 * @property {string | null} detail - Why it failed
 */

/**
 * The Codex instance an admin names, on this node, turned on and the
 * pool's own (not still holding a removed pool's login). Pairing and
 * sign-in run as the instance's user, so only the pool's own node can do
 * them.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The manifest reader
 * @param {{ pool: string, slot?: number }} target - The pool, and the
 * instance when it has several
 * @returns {Promise<CodexTarget>} The instance
 */
export const codexTarget = async (ctx, deps, target) => {
  const pool = await ctx.services.runners.getPool(target.pool);

  if (pool.kind !== 'codex') {
    throw invalid(
      `${pool.name} is a ${pool.kind} pool: only Codex instances pair and sign in`
    );
  }

  const settings = await ctx.services.settings.get('runners');

  if (!settings.codex.enabled) {
    throw conflict(
      'Codex runners are experimental and off: vespiary config set runners.codex.enabled true'
    );
  }

  if (pool.nodeId !== ctx.nodeId) {
    throw conflict(
      `${pool.name} runs on node ${pool.nodeId}; ask that node's daemon`
    );
  }

  if (target.slot === undefined && pool.instances > 1) {
    throw invalid(
      `${pool.name} has ${pool.instances} instances, each its own login: name one as ${pool.name}/<n>`
    );
  }

  const n = target.slot ?? 1;
  const manifest = await deps.readCodexManifest(settings.codex.manifest);
  const slots = await ctx.services.runners.listSlots(pool.id);
  const slot = slots.find(item => item.n === n);

  if (!manifest?.instances.some(item => item.n === n)) {
    throw conflict(
      `instance ${n} is not installed here: vespiary install runners --kind codex`
    );
  }

  if (!slot || n > pool.instances) {
    throw invalid(`${pool.name} has no instance ${n}`);
  }

  const layout = codexLayout(manifest);
  const owner = await instanceOwner(layout, n);

  if (owner !== null && owner !== pool.id) {
    throw conflict(
      `instance ${n} still holds the login of a pool removed from this node and is being reset: try again in a minute`
    );
  }

  return { pool, slot, layout };
};

/**
 * Refuses a pairing that cannot work, before anything is audited: the
 * foreground mode keeps its control socket private, and only a running
 * server gives codes.
 *
 * @param {ReconcilerDeps} deps - systemd
 * @param {CodexTarget} target - The instance
 * @returns {Promise<void>}
 */
export const checkPairable = async (deps, target) => {
  const { pool, slot } = target;
  const kind = kindOptions('codex', pool.options);

  if (kind.launch === 'foreground') {
    throw conflict(
      `${pool.name} runs Codex's foreground mode, whose control socket is private, so no pairing code can reach it: set --option launch=app-server, or pair from a Codex app on this host`
    );
  }

  const units = await deps.driver.show([codexUnit(slot.n)]);

  if (units.get(codexUnit(slot.n))?.activeState !== 'active') {
    throw conflict(
      `${pool.name}/${slot.n} is not running: start it, then pair`
    );
  }

  if (pairing.has(`${pool.id}/${slot.n}`)) {
    throw conflict(
      `a pairing code for ${pool.name}/${slot.n} is being made: each is shown to one admin only`
    );
  }
};

/**
 * Asks an instance's running server for a short-lived manual pairing code,
 * through the pairing oneshot. The code is returned once and never stored,
 * logged or audited; the file Codex printed it to is deleted at once.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {CodexTarget} target - The instance
 * @param {{ timeoutMs?: number }} [options] - How long the oneshot may take
 * @returns {Promise<{ code: string, expiresAt: number }>} The code
 */
export const pairInstance = async (ctx, deps, target, options = {}) => {
  const { pool, slot, layout } = target;

  await checkPairable(deps, target);

  const key = `${pool.id}/${slot.n}`;
  const path = layout.pairOut(slot.n);
  let text = null;

  // Checked again with no await before the add: another request may have
  // passed the check above meanwhile.
  if (pairing.has(key)) {
    throw conflict(
      `a pairing code for ${pool.name}/${slot.n} is being made: each is shown to one admin only`
    );
  }

  pairing.add(key);

  try {
    await deps.files.remove(path);
    await deps.driver.run(
      codexPairUnit(slot.n),
      options.timeoutMs ?? PAIR_TIMEOUT_MS
    );
    text = await readTextFile(path);
  } catch (error) {
    throw unavailable(
      `codex could not create a pairing code: see vespiary runners logs ${pool.name}/${slot.n}`,
      error
    );
  } finally {
    pairing.delete(key);
    await deps.files.remove(path);
  }

  return readPairOutput(text);
};

/**
 * When a sign-in's output was last written: Codex prints the device code
 * once, right after it asks for it, so this is when the code's lifetime
 * began.
 *
 * @param {string} path - The output file
 * @returns {Promise<number | null>} The time in ms, or null when gone
 */
const outputTime = async path => {
  try {
    const info = await stat(path);

    return Math.floor(info.mtimeMs);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * What an instance's sign-in shows now: its link and code while it waits,
 * or how it ended.
 *
 * @param {ReconcilerDeps} deps - systemd
 * @param {CodexTarget} target - The instance
 * @param {{ now: number, fresh?: boolean }} at - The time, and whether a
 * sign-in was just started (its output may not exist yet)
 * @returns {Promise<LoginView>} The view
 */
export const loginView = async (deps, target, at) => {
  const { slot, layout } = target;
  const text = await readTextFile(layout.loginOut(slot.n));
  const none = { url: null, userCode: null, expiresAt: null, detail: null };

  if (text === null && at.fresh) {
    return { ...none, state: 'starting' };
  }

  if (text === null) {
    if (slot.status.signedIn) {
      return { ...none, state: 'done' };
    }

    return slot.status.loginError
      ? { ...none, state: 'failed', detail: slot.status.loginError }
      : { ...none, state: 'none' };
  }

  const output = readLoginOutput(CODEX_DEVICE_FLOW, text);
  const units = await deps.driver.show([codexLoginUnit(slot.n)]);
  const alive = ALIVE.has(
    units.get(codexLoginUnit(slot.n))?.activeState ?? 'inactive'
  );

  if (output.succeeded) {
    return { ...none, state: 'done' };
  }

  if (output.failure || !alive) {
    return {
      ...none,
      state: 'failed',
      detail:
        output.failure ?? 'the sign-in ended without success: start it again',
    };
  }

  if (output.url && output.userCode) {
    const shownAt = await outputTime(layout.loginOut(slot.n));

    return {
      state: 'waiting_for_user',
      url: output.url,
      userCode: output.userCode,
      expiresAt: (shownAt ?? at.now) + LOGIN_CODE_TTL_MS,
      detail: null,
    };
  }

  return { ...none, state: 'starting' };
};

/**
 * Starts `codex login --device-auth` as the instance's user and waits until
 * it shows its link and code. The ChatGPT login lands in the instance's
 * CODEX_HOME and never passes through Vespiary.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {CodexTarget} target - The instance
 * @param {{ timeoutMs?: number, pollMs?: number }} [options] - How long to
 * wait for the link, and how often to look
 * @returns {Promise<LoginView>} The view
 */
export const startLogin = async (ctx, deps, target, options = {}) => {
  const { slot, layout } = target;
  const unit = codexLoginUnit(slot.n);
  const units = await deps.driver.show([unit]);
  const current = units.get(unit)?.activeState ?? 'inactive';

  if (ALIVE.has(current)) {
    const view = await loginView(deps, target, { now: ctx.clock.now() });

    return view;
  }

  if (current === 'failed') {
    await deps.driver.resetFailed(unit);
  }

  await deps.files.remove(layout.loginOut(slot.n));
  await deps.driver.start(unit);

  const deadline = Date.now() + (options.timeoutMs ?? LOGIN_SHOW_TIMEOUT_MS);
  const at = { now: ctx.clock.now(), fresh: true };
  let view = await loginView(deps, target, at);

  while (view.state === 'starting' && Date.now() < deadline) {
    await sleep(options.pollMs ?? LOGIN_POLL_MS);
    view = await loginView(deps, target, at);
  }

  return view;
};
