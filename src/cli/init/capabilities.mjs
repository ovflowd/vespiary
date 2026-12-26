import { NODE_CAPABILITIES, PROVIDER_IDS } from '#config/constants.mjs';
import { AGENT_NAMES } from '#providers/install-plan.mjs';
import {
  initialCapabilities,
  runsProviderJobs,
  supportedCapabilities,
} from '#services/nodes.mjs';

/** @import { AgentName, CommandContext, InitInput } from '../types.d.ts' */
/** @import { NodeCapability } from '#services/types.d.ts' */

/** What each capability means, for the question that picks them. */
const CAPABILITY_HINTS = /** @type {const} */ ({
  agents: 'lease and run agent jobs (needs agent CLIs and accounts here)',
  runners: 'host remote runner instances',
  files: 'share folders its own config names with the primary',
});

/** The `agents` hint on a platform that runs local-model jobs only (macOS). */
const LOCAL_AGENTS_HINT =
  'local-model jobs only (Ollama, MLX), run as this user';

/**
 * Whether a node on a platform runs every provider's jobs, not only local
 * models.
 *
 * @param {string} platform - `process.platform`
 * @returns {boolean} True on Linux
 */
const runsEveryProvider = platform =>
  PROVIDER_IDS.every(provider => runsProviderJobs(platform, provider));

/**
 * The agent CLIs a node's jobs need on a platform: all of them where it runs
 * every provider's jobs, and only OpenCode, which runs the local models,
 * where it runs those alone.
 *
 * @param {string} [platform] - `process.platform`
 * @returns {AgentName[]} The agent CLIs to offer
 */
export const jobAgents = (platform = process.platform) =>
  AGENT_NAMES.filter(
    name =>
      runsProviderJobs(platform, name) ||
      (name === 'opencode' && runsProviderJobs(platform, 'ollama'))
  );

/**
 * Asks what a joining node does, with only what this platform can serve on
 * offer and preselected what the node would start with anyway: `agents` on
 * Linux, nothing on a Mac, whose jobs run as the daemon's user.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @param {string} [platform] - `process.platform`
 * @returns {Promise<void>}
 */
export const askCapabilities = async (
  { prompt },
  input,
  platform = process.platform
) => {
  if (input.capabilities) {
    return;
  }

  const supported = supportedCapabilities(platform);
  const localOnly = !runsEveryProvider(platform);
  const chosen = await prompt.multiselect({
    message: 'What does this node do? (change it later on the primary)',
    options: NODE_CAPABILITIES.filter(capability =>
      supported.includes(capability)
    ).map(capability => ({
      value: capability,
      hint:
        capability === 'agents' && localOnly
          ? LOCAL_AGENTS_HINT
          : CAPABILITY_HINTS[capability],
    })),
    initialValues: initialCapabilities(null, platform),
    required: false,
  });

  input.capabilities = /** @type {NodeCapability[]} */ (chosen);
};
