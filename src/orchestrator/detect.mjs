import { missingCliMessage } from '#core/cli-missing.mjs';
import { invalid } from '#core/errors.mjs';
import { adapterRoleProblem } from '#providers/roles.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Detector, DetectResult, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { SessionMode } from './types.d.ts' */

/**
 * Checks that the provider is installed and can be the orchestrator in this
 * mode.
 *
 * @param {object} options - The provider and the settings
 * @param {ProviderAdapter} options.adapter - The provider's adapter
 * @param {Settings} options.all - All settings
 * @param {SessionMode} options.mode - How the orchestrator runs
 * @param {Detector} options.detector - Finds what is installed
 * @param {boolean} options.redetect - Whether to look again instead of
 * trusting a cached result
 * @returns {Promise<DetectResult>} What is installed
 */
export const detectProvider = async ({
  adapter,
  all,
  mode,
  detector,
  redetect,
}) => {
  const detected = await detector.detect(adapter.id, all.providers, {
    force: redetect || (adapter.id === 'claude' && all.security.gate.enabled),
  });
  if (!detected.installed) {
    if (detected.errorCode === 'ENOENT') {
      throw invalid(missingCliMessage(adapter.label));
    }
    const what = detected.errorCode ? 'cannot be run' : 'is not installed';

    throw invalid(
      `${adapter.label} ${what}${detected.detail ? `: ${detected.detail}` : ''}`
    );
  }

  const problem = adapterRoleProblem(
    adapter,
    {
      role: 'orchestrator',
      model: all.orchestrator.model,
      mode,
      providers: all.providers,
    },
    detected
  );
  if (problem) {
    throw invalid(problem);
  }

  return detected;
};
