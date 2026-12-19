/**
 * Filter again after systemd has merged its user manager environment.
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
  return result;
};
