import { join } from 'node:path';

import { readTail } from '#core/fs.mjs';

import { STARTUP_GRACE_MS } from '../constants.mjs';
import { kindOptions } from '../kinds.mjs';
import { renderArgsEnv } from '../units.mjs';
import { ALIVE, CODEX_UNIT, MCP_TOKEN_ENV } from './constants.mjs';
import { codexKind } from './kind.mjs';
import { loginFields, settleLogin, SIGNED_OUT } from './login-state.mjs';
import { codexLayout, codexLoginUnit, codexUnit } from './manifest.mjs';
import { isAuthError, readServerLog } from './status.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   CodexManifest,
 *   PoolStatus,
 *   ReconcilerDeps,
 *   RunnerPool,
 *   RunnerSlot,
 *   SlotStatus,
 *   UnitState,
 * } from '../types.d.ts'
 */

/** @typedef {ReturnType<typeof codexLayout>} CodexLayout */
/** @typedef {import('./login-state.mjs').LoginOutcome} LoginOutcome */

/** A unit systemd does not know, or that never ran. */
const INACTIVE = {
  activeState: 'inactive',
  subState: 'dead',
  mainPid: 0,
  result: 'success',
};

/**
 * Why a running instance is degraded when its log says nothing: Vespiary
 * sees only sign-ins it ran, so one made by hand on the host shows as this
 * until it signs in through Vespiary.
 */
const NOT_SIGNED_IN = 'not signed in to ChatGPT through Vespiary';

/** Lines of the server's log read for its status. */
const LOG_LINES = 200;

/**
 * The status of a Codex pool on a node without the Codex install.
 *
 * @type {PoolStatus}
 */
const NOT_INSTALLED = {
  state: 'not-installed',
  busy: 0,
  detail: 'run vespiary install runners --kind codex as root',
};

/**
 * The config.toml each start copies into CODEX_HOME: the login in a file
 * (there is no keyring under systemd), secrets kept out of the shell
 * commands sessions run, and Vespiary's MCP server when the instance has a
 * token. The token itself stays in the environment file.
 *
 * @param {{ pool: RunnerPool, n: number, mcpUrl: string | null }} input - The
 * pool, the instance and the MCP endpoint
 * @returns {string} The file
 */
export const renderCodexConfig = ({ pool, n, mcpUrl }) =>
  [
    `# Written by Vespiary for ${pool.name}/${n}; replaced on every start.`,
    'cli_auth_credentials_store = "file"',
    '',
    '[shell_environment_policy]',
    // Codex's default keeps *TOKEN*, *KEY* and *SECRET* variables in shells;
    // this drops them, the MCP token included.
    'ignore_default_excludes = false',
    ...(mcpUrl
      ? [
          '',
          '[mcp_servers.vespiary]',
          `url = ${JSON.stringify(`${mcpUrl}/mcp`)}`,
          `bearer_token_env_var = "${MCP_TOKEN_ENV}"`,
        ]
      : []),
    '',
  ].join('\n');

/**
 * Gives an instance a `runner` token for Vespiary's MCP server when it
 * should have one, and takes it away when not. One server serves one
 * person, so the token lives as long as the instance keeps MCP.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, layout: CodexLayout,
 * wanted: boolean }} target - The instance, and whether it gets MCP
 * @returns {Promise<boolean>} Whether the instance has a token now
 */
const syncToken = async (ctx, deps, { pool, slot, layout, wanted }) => {
  const path = join(layout.config(slot.n), 'mcp.env');
  const scope = `runner:${pool.id}/${slot.n}`;
  const url = ctx.url();

  if (!wanted) {
    await deps.files.remove(path);

    if (slot.tokenId) {
      await ctx.services.tokens.revokeScope(scope);
      await ctx.services.runners.setSlotToken(pool.id, slot.n, null);
    }

    return false;
  }

  const present = await deps.files.exists(path);

  // Without a public URL there is nothing to point a new token at; an
  // existing one stays.
  if (!url) {
    return present && Boolean(slot.tokenId);
  }

  if (present && slot.tokenId) {
    return true;
  }

  await ctx.services.tokens.revokeScope(scope);

  const token = await ctx.services.tokens.create({
    label: `runner ${pool.name}/${slot.n}`,
    role: 'runner',
    scope,
  });

  // Only systemd reads it (EnvironmentFile=), so the instance user, and the
  // sessions it runs, get no copy on disk.
  await deps.files.write(path, `${MCP_TOKEN_ENV}=${token.token}\n`, 0o600);
  await ctx.services.runners.setSlotToken(pool.id, slot.n, token.id);

  return true;
};

/**
 * The state of one instance from its unit and its log.
 *
 * @param {UnitState} unit - The server's unit
 * @param {{ shouldRun: boolean, enabled: boolean, held: boolean,
 * started: boolean, connected: boolean | null, launch: string,
 * young: boolean, signedIn: boolean, authError: boolean }} seen - What the
 * reconciler saw and did; `held` when an admin drained this instance, or
 * the pool no longer uses it; `signedIn` when a sign-in through Vespiary
 * succeeded, and `authError` when the server's log, since its last start,
 * reads like a missing, expired or revoked login
 * @returns {string} The state
 */
export const instanceState = (unit, seen) => {
  const alive = ALIVE.has(unit.activeState);

  if (unit.activeState === 'failed') {
    return 'failed';
  }

  if (!seen.shouldRun) {
    if (alive) {
      return 'stopping';
    }

    return seen.enabled && !seen.held ? 'stopped' : 'disabled';
  }

  if (unit.activeState === 'deactivating') {
    return 'stopping';
  }

  if (seen.started || unit.activeState !== 'active') {
    return alive || seen.started ? 'starting' : 'down';
  }

  return activeState(seen);
};

/**
 * The state of an instance whose server is active and was not just
 * started.
 *
 * @param {{ connected: boolean | null, launch: string, young: boolean,
 * signedIn: boolean, authError: boolean }} seen - What its log and its
 * sign-in say
 * @returns {string} The state
 */
const activeState = seen => {
  // A server without a usable login keeps running, but no paired device
  // can reach it: that is the failure that matters most.
  if (!seen.signedIn || seen.authError) {
    return 'degraded';
  }

  // The app-server prints no status: past the login, a server that runs is
  // all there is.
  if (seen.launch !== 'foreground' || seen.connected !== null) {
    return 'running';
  }

  return seen.young ? 'starting' : 'degraded';
};

/**
 * Starts, restarts or stops an instance's server toward what it should do.
 * A failed unit is left alone until an admin starts the pool again.
 *
 * @param {ReconcilerDeps} deps - The driver
 * @param {number} n - The instance
 * @param {{ unit: UnitState, shouldRun: boolean, restart: boolean }} seen - Its
 * unit, whether it should run, and whether to restart it
 * @returns {Promise<boolean>} Whether it was started or restarted
 */
const driveInstance = async (deps, n, { unit, shouldRun, restart }) => {
  const name = codexUnit(n);

  if (!shouldRun) {
    if (ALIVE.has(unit.activeState) && unit.activeState !== 'deactivating') {
      await deps.driver.stop(name);
    }

    return false;
  }

  if (restart) {
    if (unit.activeState === 'failed') {
      await deps.driver.resetFailed(name);
    }

    if (unit.activeState === 'active') {
      await deps.driver.restart(name);
    } else {
      await deps.driver.start(name);
    }

    return true;
  }

  if (unit.activeState === 'inactive') {
    await deps.driver.start(name);

    return true;
  }

  return false;
};

/**
 * Writes what an instance's units read: its flags and its config.toml.
 *
 * @param {ReconcilerDeps} deps - The files
 * @param {{ pool: RunnerPool, n: number, layout: CodexLayout,
 * options: Record<string, any>, mcpUrl: string | null }} input - The
 * instance, its options and its MCP endpoint when it has a token
 * @returns {Promise<void>}
 */
const writeInstanceFiles = async (deps, input) => {
  const { pool, n, layout, options, mcpUrl } = input;
  const args = codexKind.slotArgs({
    pool,
    manifest: /** @type {any} */ (null),
    options,
    slot: n,
  });

  await deps.files.write(
    join(layout.config(n), 'codex.env'),
    renderArgsEnv('CODEX_ARGS', args),
    0o640
  );
  await deps.files.write(
    join(layout.config(n), 'config.toml'),
    renderCodexConfig({ pool, n, mcpUrl }),
    0o640
  );
};

/**
 * What an instance should do: whether the pool uses it, whether an admin
 * held it back, and whether it should run.
 *
 * @param {RunnerPool} pool - The pool
 * @param {RunnerSlot} slot - The instance
 * @param {{ enabled: boolean, ready: boolean }} seen - Whether Codex runners
 * are turned on, and whether the instance is the pool's yet (not still
 * holding another pool's login)
 * @returns {{ usable: boolean, held: boolean, shouldRun: boolean }} The plan
 */
const instancePlan = (pool, slot, { enabled, ready }) => {
  const usable = slot.n <= pool.instances && ready;
  const held = !usable || slot.desired !== 'running';

  return {
    usable,
    held,
    shouldRun: enabled && !held && pool.desired === 'running',
  };
};

/**
 * An instance's state and what its log says, from its unit, its sign-in
 * and the end of its log.
 *
 * @param {CodexLayout} layout - The install's paths
 * @param {{ pool: RunnerPool, n: number, unit: UnitState,
 * login: LoginOutcome, seen: { shouldRun: boolean, enabled: boolean,
 * held: boolean, started: boolean, launch: string, young: boolean } }}
 * instance - The instance, its server unit, its sign-in, and what the
 * reconciler saw and did
 * @returns {Promise<{ state: string, connected: boolean | null,
 * serverName: string | null, lastError: string | null }>} The fields
 */
const instanceHealth = async (layout, { pool, n, unit, login, seen }) => {
  const tail = await readTail(layout.log(n), LOG_LINES);
  const log = readServerLog(tail.text);
  const signedIn = login.signedIn === true;
  const state = instanceState(unit, {
    ...seen,
    connected: log.connected,
    signedIn,
    authError: isAuthError(log.lastError),
  });
  const unsigned =
    state === 'degraded' && !signedIn
      ? `${NOT_SIGNED_IN}: vespiary runners login ${pool.name}/${n}`
      : null;

  return {
    state,
    connected: log.connected,
    serverName: log.serverName,
    lastError: log.lastError ?? unsigned,
  };
};

/**
 * One instance: its files, its token, its sign-in, its unit and its status.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {{ pool: RunnerPool, slot: RunnerSlot, layout: CodexLayout,
 * options: Record<string, any>, units: Map<string, UnitState>,
 * enabled: boolean, ready: boolean, restart: boolean, now: number }} input
 * - The instance, whether it is the pool's yet, and what the pool decided
 * @returns {Promise<SlotStatus>} Its status
 */
const reconcileInstance = async (ctx, deps, input) => {
  const { pool, slot, layout, options, units, enabled, now } = input;
  const { usable, held, shouldRun } = instancePlan(pool, slot, {
    enabled,
    ready: input.ready,
  });
  const hasToken = await syncToken(ctx, deps, {
    pool,
    slot,
    layout,
    wanted: enabled && usable && pool.mcpEnabled,
  });

  if (usable) {
    await writeInstanceFiles(deps, {
      pool,
      n: slot.n,
      layout,
      options,
      mcpUrl: hasToken ? ctx.url() : null,
    });
  }

  const unit = units.get(codexUnit(slot.n)) ?? INACTIVE;
  /** @type {LoginOutcome} */
  let login = SIGNED_OUT;

  if (usable) {
    login = await settleLogin(deps, {
      slot,
      layout,
      unit: units.get(codexLoginUnit(slot.n)) ?? INACTIVE,
      now,
    });
  }

  const started = await driveInstance(deps, slot.n, {
    unit,
    shouldRun,
    restart: input.restart,
  });
  const startedAt = started ? now : (slot.status.startedAt ?? null);
  const health = await instanceHealth(layout, {
    pool,
    n: slot.n,
    unit,
    login,
    seen: {
      shouldRun,
      enabled,
      held,
      started,
      launch: options.launch,
      young: startedAt !== null && now - startedAt < STARTUP_GRACE_MS,
    },
  });

  return {
    ...health,
    activeState: unit.activeState,
    ...loginFields({ pool, slot, unit, started, ready: input.ready }, login),
    startedAt,
  };
};

/**
 * A Codex pool's state from its instances. There is no orchestrator: the
 * pool runs when every instance it should run does.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ states: string[], enabled: boolean }} seen - The instances'
 * states, and whether Codex runners are turned on
 * @returns {string} The state
 */
export const codexPoolState = (pool, { states, enabled }) => {
  const alive = states.some(state =>
    ['starting', 'running', 'degraded', 'stopping'].includes(state)
  );

  if (states.includes('failed')) {
    return 'failed';
  }

  if (pool.desired === 'stopped') {
    return alive ? 'stopping' : 'stopped';
  }

  if (pool.desired === 'drained') {
    return alive ? 'draining' : 'drained';
  }

  if (!enabled) {
    return alive ? 'stopping' : 'disabled';
  }

  const serving = states.filter(state => state !== 'disabled');
  const running = serving.filter(state => state === 'running').length;

  if (serving.length > 0 && running === serving.length) {
    return 'running';
  }

  if (running > 0 || serving.includes('degraded')) {
    return 'degraded';
  }

  return serving.includes('starting') ? 'starting' : 'down';
};

/**
 * The status a Codex pool records, from its instances.
 *
 * @param {RunnerPool} pool - The pool
 * @param {{ slots: { n: number, status: SlotStatus }[], enabled: boolean,
 * restart: boolean, installed: number, now: number }} seen - Its
 * instances, the setting, whether this tick restarted them, the install's
 * size and the time
 * @returns {PoolStatus} The status
 */
const codexPoolStatus = (pool, seen) => {
  const { enabled, restart, now } = seen;
  const usable = seen.slots.filter(slot => slot.n <= pool.instances);
  const state = codexPoolState(pool, {
    states: usable.map(slot => slot.status.state),
    enabled,
  });
  const bad = ['down', 'failed', 'degraded'].includes(state);

  return {
    state,
    unit: `${CODEX_UNIT}@*.service`,
    busy: 0,
    installed: seen.installed,
    connected: null,
    lastError: usable.map(slot => slot.status.lastError).find(Boolean) ?? null,
    downSince: bad ? (pool.status.downSince ?? now) : null,
    appliedRestart: restart
      ? pool.restartGeneration
      : (pool.status.appliedRestart ?? 0),
    startedAt: restart ? now : (pool.status.startedAt ?? null),
    ...(enabled ? {} : { detail: 'turn on runners.codex.enabled' }),
  };
};

/**
 * One Codex pool on this node: each instance's files, token, sign-in, unit
 * and status. Units stop when `runners.codex.enabled` is off.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {{ pool: RunnerPool, manifest: CodexManifest | null,
 * enabled: boolean, ready: Set<number> }} input - The pool, the Codex
 * install, the setting, and the instances that are the pool's (see
 * `sweepCodexInstances`)
 * @returns {Promise<void>}
 */
export const reconcileCodexPool = async (ctx, deps, input) => {
  const { pool, manifest, enabled, ready } = input;
  const { runners } = ctx.services;

  if (!manifest) {
    await runners.recordStatus(pool.id, NOT_INSTALLED, []);

    return;
  }

  const layout = codexLayout(manifest);
  const options = kindOptions('codex', pool.options);
  const installed = new Set(manifest.instances.map(item => item.n));
  const slots = await runners.listSlots(pool.id);
  const known = slots.filter(slot => installed.has(slot.n));
  const units = await deps.driver.show(
    known.flatMap(slot => [codexUnit(slot.n), codexLoginUnit(slot.n)])
  );
  const now = ctx.clock.now();
  const restart =
    enabled &&
    pool.desired === 'running' &&
    pool.restartGeneration > (pool.status.appliedRestart ?? 0);
  /** @type {{ n: number, status: SlotStatus }[]} */
  const slotStatuses = [];

  for (const slot of known) {
    const status = await reconcileInstance(ctx, deps, {
      pool,
      slot,
      layout,
      options,
      units,
      enabled,
      ready: ready.has(slot.n),
      restart,
      now,
    });

    slotStatuses.push({ n: slot.n, status });
  }

  const status = codexPoolStatus(pool, {
    slots: slotStatuses,
    enabled,
    restart,
    installed: manifest.instances.length,
    now,
  });

  await runners.recordStatus(pool.id, status, slotStatuses);
};
