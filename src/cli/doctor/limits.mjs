import { mem } from 'systeminformation';

import { minimalEnv } from '#core/process.mjs';
import {
  configured,
  installed,
  isolatedBudget,
  supportedProperties,
} from '#executor/controls.mjs';
import { withUserRuntimeDir } from '#executor/launcher.mjs';
import { hostMemory, budgetWarning, unitLimits } from '#executor/limits.mjs';

/** @import {Settings} from '#config/types.d.ts' */
/** @import {Check} from '../types.d.ts' */

/**
 * Check the same manager and properties used to start jobs.
 * @param {Settings['executor']} executor - Daemon settings
 * @param {boolean} isolated - Agent socket enabled
 * @param {NodeJS.ProcessEnv} env - Daemon environment
 * @returns {Promise<Check>} Resource warnings
 */
export const limitsCheck = async (executor, isolated, env) => {
  const { limits } = executor;
  const memory = await mem()
    .then(reading => hostMemory(reading))
    .catch(() => null);
  const warnings = [];
  let budget;
  if (isolated) {
    const actual = await installed();
    budget = isolatedBudget(limits, actual);
    const requested = configured(limits);
    if (
      !actual ||
      actual.memoryMax !== requested.memoryMax ||
      actual.tasksMax !== requested.tasksMax ||
      actual.cpuQuota !== requested.cpuQuota
    ) {
      warnings.push(
        actual
          ? 'Installed agent limits differ from settings. Service reinstall needed.'
          : 'Cannot verify installed agent limits. Check systemd and reinstall the service if needed.'
      );
    }
  } else if (executor.launcher !== 'detached' && process.platform === 'linux') {
    const manager = await withUserRuntimeDir(minimalEnv(env));
    const properties = await supportedProperties(manager, limits);
    const missing = unitLimits(limits).filter(
      property => !properties.includes(property)
    );
    if (missing.length) {
      warnings.push(
        `User manager lacks delegated controllers or property support. Unenforced: ${missing.join(', ')}.`
      );
    }
  }
  const warning = budgetWarning(memory?.total ?? 0, limits, budget);
  if (warning) {
    warnings.unshift(warning);
  }
  const detail = warnings.join(' ');
  return {
    id: 'job-limits',
    label: 'Job limits',
    status: detail ? 'warn' : 'ok',
    detail: detail || 'Job memory budget fits this host',
  };
};
