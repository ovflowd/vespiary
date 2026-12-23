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
