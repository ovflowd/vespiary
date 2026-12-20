import { minimalEnv } from '#core/process.mjs';
import {
  configured,
  installed,
  supportedProperties,
} from '#executor/controls.mjs';
import { withUserRuntimeDir } from '#executor/launcher.mjs';
import { unitLimits } from '#executor/limits.mjs';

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
  const warnings = [];
  if (isolated) {
    const actual = await installed();
    const requested = configured(limits);
    if (
      !actual ||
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
  const detail = warnings.join(' ');
  return {
    id: 'job-limits',
    label: 'Job limits',
    status: detail ? 'warn' : 'ok',
    detail: detail || 'Configured unit controls are available',
  };
};
