import { z } from 'zod';

import { invalid } from '#core/errors.mjs';

import { codexKind } from './codex/kind.mjs';
import { github } from './github/kind.mjs';
import { orchestratorOf, runnerLayout } from './manifest.mjs';

/** @import { KindArgsInput, RunnerKind } from './types.d.ts' */

const claudeOptions = z
  .strictObject({
    hookConcurrency: z.number().int().min(1).max(16).default(4),
    hookTimeoutSec: z.number().int().min(10).max(600).default(60),
    expectedSpawnSec: z.number().int().min(30).max(3600).default(120),
    minIdle: z.number().int().min(0).max(16).default(0),
    keepImages: z.boolean().default(false),
    logLevel: z.enum(['info', 'debug']).default('info'),
  })
  .refine(value => value.hookTimeoutSec + 5 < value.expectedSpawnSec, {
    message:
      'expectedSpawnSec must exceed hookTimeoutSec + 5, as the vendor checks at startup',
    path: ['expectedSpawnSec'],
  });

/**
 * `claude self-hosted-runner` in orchestrator mode. The vendor orchestrator
 * alone holds the environment secret; for each queued claude.ai session it
 * runs the spawn-runner hook, which starts one slot with a single-use work
 * order. Sessions never see the long-lived secret.
 *
 * @type {RunnerKind}
 */
const claude = {
  id: 'claude',
  provider: 'claude',
  experimental: false,
  shape: 'orchestrated',
  serves: 'new claude.ai sessions wait for another runner',
  repeatAlerts: true,
  // `--health-host` on both the orchestrator and the runner.
  minVersion: '2.1.341',
  title: 'Claude Code (claude.ai self-hosted environment)',
  options: claudeOptions,
  mcp: true,
  /**
   * The vendor orchestrator's flags; the secret comes as a credential.
   *
   * @param {KindArgsInput} input - The pool, install and options
   * @returns {string[]} The flags
   */
  orchestratorArgs({ manifest, options }) {
    const layout = runnerLayout(manifest);

    return [
      '--hooks-dir',
      layout.hooksDir,
      '--hook-concurrency',
      String(options.hookConcurrency),
      '--hook-timeout',
      String(options.hookTimeoutSec),
      '--expected-spawn-seconds',
      String(options.expectedSpawnSec),
      '--min-idle',
      String(options.minIdle),
      // The vendor asks for at least the hook timeout plus 10 s.
      '--shutdown-drain-sec',
      String(options.hookTimeoutSec + 10),
      '--health-host',
      '127.0.0.1',
      '--health-port',
      String(orchestratorOf(manifest).healthPort),
      '--log-level',
      options.logLevel,
    ];
  },
  /**
   * One slot's runner flags: one session, health on loopback, its own work
   * directory, and repositories that cannot loosen its settings.
   *
   * @param {KindArgsInput & { slot: number }} input - The pool, install and
   * slot
   * @returns {string[]} The flags
   */
  slotArgs({ pool, manifest, slot }) {
    const layout = runnerLayout(manifest);
    const entry = manifest.slots.find(item => item.n === slot);

    if (!entry) {
      throw invalid(`slot ${slot} is not installed`);
    }

    return [
      '--capacity',
      '1',
      '--health-host',
      '127.0.0.1',
      '--health-port',
      String(entry.healthPort),
      '--base-dir',
      layout.slotWork(slot),
      '--client-label',
      pool.label ?? pool.name,
      '--remove-session-state',
      '--confine-repo-settings',
      'enforce',
      '--push-outcome-on-release',
    ];
  },
};

/**
 * Runner kinds by id. A kind is separate from a provider: GitHub Actions has
 * no models or accounts, so it is a kind with `provider: null`. Codex's
 * remote control is experimental and off until `runners.codex.enabled`
 * (docs/runners.md#codex-remote-control-experimental).
 *
 * @type {Readonly<Record<string, RunnerKind>>}
 */
export const RUNNER_KINDS = Object.freeze({ claude, codex: codexKind, github });

export const RUNNER_KIND_IDS = Object.keys(RUNNER_KINDS);

/**
 * A runner kind by id.
 *
 * @param {string} id - The kind id
 * @returns {RunnerKind} The kind
 */
export const runnerKind = id => {
  const kind = RUNNER_KINDS[id];

  if (!kind) {
    throw invalid(
      `unknown runner kind ${JSON.stringify(id)} (one of ${RUNNER_KIND_IDS.join(', ')})`
    );
  }

  return kind;
};

/**
 * A kind's options with their defaults, validated.
 *
 * @param {string} id - The kind id
 * @param {unknown} options - The options as stored or given
 * @returns {Record<string, any>} The options
 */
export const kindOptions = (id, options) => {
  const parsed = runnerKind(id).options.safeParse(options ?? {});

  if (!parsed.success) {
    throw invalid(`invalid ${id} runner options`, parsed.error.issues);
  }

  return parsed.data;
};
