import { invalid } from '#core/errors.mjs';

/**
 * Checks one value for a systemd environment file: no newlines, quotes,
 * `$` or backslashes, which the file would read as syntax.
 *
 * @param {string} value - The value
 * @returns {string} The value
 */
const envValue = value => {
  if (!/^(?:[\w./:@%+=,-]+(?: [\w./:@%+=,-]+)*)?$/.test(value)) {
    throw invalid('a GitHub runner setting is not a plain word');
  }

  return value;
};

/**
 * The environment file of one start of a GitHub slot. A JIT runner gets its
 * single-use config here, never in argv; a persistent one gets the inputs
 * of `config.sh`, its registration token included.
 *
 * @param {{ jitConfig?: string, persistent?: { url: string, token: string,
 * name: string, labels: string[], group: string, workFolder: string } }}
 * input - What this start needs
 * @returns {string} The file
 */
export const renderCiEnv = input => {
  if (input.jitConfig) {
    return `ACTIONS_RUNNER_INPUT_JITCONFIG=${envValue(input.jitConfig)}\n`;
  }

  const persistent = input.persistent;

  if (!persistent) {
    throw invalid('a GitHub slot start needs a JIT config or a registration');
  }

  return [
    'VESPIARY_CI_PERSISTENT=1',
    `ACTIONS_RUNNER_INPUT_URL=${envValue(persistent.url)}`,
    `ACTIONS_RUNNER_INPUT_TOKEN=${envValue(persistent.token)}`,
    `ACTIONS_RUNNER_INPUT_NAME=${envValue(persistent.name)}`,
    `ACTIONS_RUNNER_INPUT_LABELS=${envValue(persistent.labels.join(','))}`,
    `ACTIONS_RUNNER_INPUT_RUNNERGROUP=${envValue(persistent.group)}`,
    `ACTIONS_RUNNER_INPUT_WORK=${envValue(persistent.workFolder)}`,
    '',
  ].join('\n');
};
