import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VERSION } from '#core/version.mjs';

import { jobContract, liveJob } from './job.mjs';
import { CheckFailure, offline } from './launch.mjs';
import { configureLive } from './live.mjs';
import { orchestratorContract } from './orchestrator.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Detector} from '../types.d.ts' */
/** @import {Role} from './types.d.ts' */

export const roles = /** @type {const} */ (['job', 'orchestrator']);

/**
 * @param {string} provider - Registered id
 * @param {Role} role - One independent check
 * @param {{ctx:ModuleContext,detector:Detector}} [live] - Explicit real run
 */
export async function conform(provider, role, live) {
  const result = {
    provider,
    role,
    live: Boolean(live),
    version: VERSION,
    date: new Date().toISOString(),
  };
  try {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'conform-'));
    const root = await realpath(dir.path);
    const trial = offline(provider, root);
    if (live) {
      trial.deadline =
        Date.now() + (['mlx', 'ollama'].includes(provider) ? 180000 : 120000);
      await configureLive(live.ctx, trial, live.detector, role);
    }
    if (role === 'orchestrator') {
      await orchestratorContract(trial);
    } else if (live) {
      await liveJob(trial);
    } else {
      await jobContract(trial);
    }
    if (!live && provider === 'grok') {
      const fallback = offline(provider, join(root, 'opencode'));
      await mkdir(fallback.opts.filesDir);
      fallback.opts.settings = { ...fallback.opts.settings, via: 'opencode' };
      if (role === 'job') {
        await jobContract(fallback);
      } else {
        await orchestratorContract(fallback);
      }
    }
    return { ...result, ok: true, reason: null };
  } catch (error) {
    const reason =
      error instanceof CheckFailure
        ? error.message
        : 'Check CLI, account, sandbox and scratch directory permissions';
    return { ...result, ok: false, reason };
  }
}
