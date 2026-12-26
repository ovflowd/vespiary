import { InvalidArgumentError } from 'commander';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { USUAL_FALLBACKS } from '#web/lib/orchestrator-fallbacks.mjs';

import { DURATION_UNITS_SEC, FALSE_WORDS, TRUE_WORDS } from './constants.mjs';

/** @import { FallbackOptions } from './types.d.ts' */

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
 * Reads the providers an orchestrator may move to (a commander argParser,
 * which cannot give null).
 *
 * @param {string} value - `auto`, `none` or provider ids with commas between
 * @returns {string[] | 'auto'} The providers in order
 */
export const parseFallbacks = value => {
  if (value === 'auto') {
    return value;
  }
  if (value === 'none') {
    return [];
  }

  return value.split(',').map(item => {
    const id = item.trim();
    if (!(/** @type {readonly string[]} */ (PROVIDER_IDS).includes(id))) {
      throw new InvalidArgumentError(
        `${id} is not a provider. Use "none", "auto" or provider ids such as grok,codex. A fallback runs its provider's default model.`
      );
    }

    return id;
  });
};

/**
 * The setting `--fallbacks` changes.
 *
 * @param {FallbackOptions} options - The command's options
 * @returns {{ fallbacks?: string[] }} The change, or nothing without the option
 */
export const fallbackPatch = ({ fallbacks }) => {
  if (fallbacks === undefined) {
    return {};
  }

  return { fallbacks: fallbacks === 'auto' ? USUAL_FALLBACKS : fallbacks };
};

/**
 * What `--fallbacks` saved, for people. It applies at once, unlike the rest of
 * an orchestrator's target.
 *
 * @param {FallbackOptions} options - The command's options
 * @returns {string} e.g. `fallbacks grok, then codex`, empty without the option
 */
export const describeFallbacks = ({ fallbacks }) => {
  if (fallbacks === undefined) {
    return '';
  }
  if (fallbacks === 'auto') {
    return 'fallbacks in the usual order';
  }

  return `fallbacks ${fallbacks.join(', then ') || 'off'}`;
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

  const seconds = Number(match[1]) * DURATION_UNITS_SEC[unit];

  if (!Number.isSafeInteger(seconds)) {
    throw new InvalidArgumentError(
      'duration in seconds must be a safe integer'
    );
  }

  return seconds;
};
