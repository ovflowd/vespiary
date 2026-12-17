import { join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';

import { ALIVE, OWNER_FILE } from './constants.mjs';
import {
  codexLayout,
  codexLoginUnit,
  codexPairUnit,
  codexResetUnit,
  codexUnit,
} from './manifest.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { CodexManifest, ReconcilerDeps, RunnerPool } from '../types.d.ts' */

/** A reset oneshot systemd does not know yet. */
const INACTIVE_RESET = { activeState: 'inactive', result: 'success' };

/** What the daemon wrote for an instance, deleted with its login. */
const INSTANCE_FILES = ['codex.env', 'config.toml', 'mcp.env'];

/**
 * The pool whose login an instance's CODEX_HOME holds, from its owner file.
 *
 * @param {ReturnType<typeof codexLayout>} layout - The install's paths
 * @param {number} n - The instance
 * @returns {Promise<string | null>} The pool id, or null when the home is
 * clean
 */
export const instanceOwner = async (layout, n) => {
  const text = await readTextFile(join(layout.config(n), OWNER_FILE));

  return text?.trim() || null;
};

/**
 * Stops an instance's server, sign-in and pairing, then signs it out and
 * empties its CODEX_HOME and work directory through the reset oneshot,
 * and deletes what the daemon wrote for it. The oneshot is started without
 * waiting, so a slow `codex logout` never holds up the other pools; a
 * later tick sees how it ended. The owner file goes last, so a reset cut
 * short runs again.
 *
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {ReturnType<typeof codexLayout>} layout - The install's paths
 * @param {{ n: number, started: Set<number> }} instance - The instance,
 * and the instances whose reset this daemon started and has not seen end
 * @returns {Promise<boolean>} Whether the instance is clean now; false
 * while its units are still stopping or the reset still runs
 */
const resetInstance = async (deps, layout, { n, started }) => {
  const units = [codexUnit(n), codexLoginUnit(n), codexPairUnit(n)];
  const reset = codexResetUnit(n);
  const states = await deps.driver.show([...units, reset]);
  let stopping = false;

  for (const unit of units) {
    const state = states.get(unit)?.activeState ?? 'inactive';

    if (ALIVE.has(state)) {
      stopping = true;

      if (state !== 'deactivating') {
        await deps.driver.stop(unit);
      }
    }
  }

  const resetState = states.get(reset) ?? INACTIVE_RESET;

  if (stopping || ALIVE.has(resetState.activeState)) {
    return false;
  }

  if (!started.has(n)) {
    if (resetState.activeState === 'failed') {
      await deps.driver.resetFailed(reset);
    }

    started.add(n);
    await deps.driver.start(reset);

    return false;
  }

  started.delete(n);

  if (resetState.activeState === 'failed' || resetState.result !== 'success') {
    throw unavailable(
      `${reset} failed (${resetState.result}): see the instance's log`
    );
  }

  for (const name of INSTANCE_FILES) {
    await deps.files.remove(join(layout.config(n), name));
  }

  await deps.files.remove(layout.loginOut(n));
  await deps.files.remove(layout.pairOut(n));
  await deps.files.remove(join(layout.config(n), OWNER_FILE));

  return true;
};

/**
 * Hands each installed Codex instance to the pool that uses it, resetting
 * it first when it still holds another pool's login, or a login no pool
 * uses any more: after `runners rm`, or when a pool shrinks. Without this,
 * devices paired under a removed pool would regain control once a new
 * pool started the same instance.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {{ manifest: CodexManifest, pool: RunnerPool | null,
 * failed: Set<number>, started: Set<number> }} input - The install, this
 * node's Codex pool if any, the instances whose reset failed already
 * (warned once), and those whose reset was started and not seen to end
 * @returns {Promise<Set<number>>} The instances the pool may use now
 */
export const sweepCodexInstances = async (ctx, deps, input) => {
  const { manifest, pool, failed, started } = input;
  const layout = codexLayout(manifest);
  const log = ctx.log.child({ component: 'runners' });
  /** @type {Set<number>} */
  const ready = new Set();

  for (const { n } of manifest.instances) {
    const claimant = pool && n <= pool.instances ? pool.id : null;
    let owner = await instanceOwner(layout, n);

    if (owner !== null && owner !== claimant) {
      try {
        const clean = await resetInstance(deps, layout, { n, started });

        if (!clean) {
          continue;
        }

        owner = null;
        failed.delete(n);
        log.info({ instance: n }, 'codex instance reset');
      } catch (error) {
        if (!failed.has(n)) {
          failed.add(n);
          log.warn({ err: error, instance: n }, 'codex instance reset failed');
        }

        continue;
      }
    }

    if (claimant === null) {
      continue;
    }

    if (owner === null) {
      await deps.files.write(
        join(layout.config(n), OWNER_FILE),
        `${claimant}\n`,
        0o600
      );
    }

    ready.add(n);
  }

  return ready;
};
