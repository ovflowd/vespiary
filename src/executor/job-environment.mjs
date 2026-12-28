/** @import { LaunchSpec } from './types.d.ts' */
import { z } from 'zod';

import { REAL_COMMITS_ENV } from '#core/constants.mjs';

/**
 * Filter again after systemd has merged its user manager environment. Neither
 * that nor a provider's settings can make Git show replaced commits.
 * @param {NodeJS.ProcessEnv} env - Launch or wrapper environment
 * @returns {Record<string,string>} Job variables
 */
export const jobEnvironment = env => {
  /** @type {Record<string,string>} */
  const result = {};
  const credentials =
    /^(?:(?:GH|GITHUB|GLAB|GITLAB)_(?:\w*TOKEN|CONFIG_DIR|HOST)|CI_JOB_TOKEN|XDG_CONFIG_HOME)$/i;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !credentials.test(key)) {
      result[key] = value;
    }
  }
  return { ...result, ...REAL_COMMITS_ENV };
};

/** Keep the second provider's variables out of the author's child processes.
 * @param {Record<string,string>} env - Wrapper environment
 * @param {LaunchSpec} spec - Launch
 * @returns {Record<string,string>|undefined} Separate environment */
export function fixEnvironment(env, spec) {
  const encoded = env.VESPIARY_FIX_ENV;
  delete env.VESPIARY_FIX_ENV;
  if (spec.gate?.firstFix?.invocation && encoded) {
    return jobEnvironment(
      z.record(z.string(), z.string()).parse(JSON.parse(encoded))
    );
  }
}
