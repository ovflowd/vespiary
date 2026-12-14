import { InvalidArgumentError } from 'commander';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { DURATION_UNITS_SEC, FALSE_WORDS, TRUE_WORDS } from './constants.mjs';

const DURATION = /^(\d+)([smhdw]?)$/;

/**
 * Splits `claude`, `claude:opus` or `opencode:anthropic/claude-sonnet-4` into
 * provider and model, at the first colon (a commander argParser).
 *
 * @param {string} value - The spec
 * @returns {{ provider: typeof PROVIDER_IDS[number], model: string | null }}
 * The provider and the model, null for the CLI's default
 */
export const parseProviderSpec = value => {
  const colon = value.indexOf(':');
  const provider = colon === -1 ? value : value.slice(0, colon);
  const model = colon === -1 ? null : value.slice(colon + 1).trim() || null;

  if (!(/** @type {readonly string[]} */ (PROVIDER_IDS).includes(provider))) {
    throw new InvalidArgumentError(
      `unknown provider ${provider} (one of ${PROVIDER_IDS.join(', ')})`
    );
  }

  return {
    provider: /** @type {typeof PROVIDER_IDS[number]} */ (provider),
    model,
  };
};

/**
 * Reads a boolean the way people type it: true/false, on/off, yes/no, 1/0,
 * enable(d)/disable(d).
 *
 * @param {string} value - The text
 * @returns {boolean} The boolean
 */
export const parseBoolean = value => {
  const lower = value.trim().toLowerCase();

  if (TRUE_WORDS.has(lower)) {
    return true;
  }

  if (FALSE_WORDS.has(lower)) {
    return false;
  }

  throw invalid(
    `expected a boolean (true/false, on/off, yes/no), got ${JSON.stringify(value)}`
  );
};

/**
 * Reads `90`, `90s`, `15m`, `12h`, `30d` or `2w` as seconds (a commander
 * argParser).
 *
 * @param {string} value - The duration
 * @returns {number} The duration in seconds
 */
export const parseDurationSec = value => {
  const match = DURATION.exec(value.trim());

  if (!match) {
    throw new InvalidArgumentError(
      'expected a duration such as 3600, 15m, 12h, 30d or 2w'
    );
  }

  const unit = /** @type {keyof typeof DURATION_UNITS_SEC} */ (match[2] || 's');

  return Number(match[1]) * DURATION_UNITS_SEC[unit];
};
