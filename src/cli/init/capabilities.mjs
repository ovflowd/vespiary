import {
  NODE_CAPABILITIES,
  PLATFORM_CAPABILITIES,
} from '#config/constants.mjs';

/** @import { CommandContext, InitInput } from '../types.d.ts' */
/** @import { NodeCapability } from '#services/types.d.ts' */

/** What each capability means, for the question that picks them. */
const CAPABILITY_HINTS = /** @type {const} */ ({
  agents: 'lease and run agent jobs (needs agent CLIs and accounts here)',
  runners: 'host remote runner instances',
  files: 'share folders with the primary (coming soon)',
});

/**
 * Asks what a joining node does, with only what this platform can serve on
 * offer and `agents` preselected where it runs.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
export const askCapabilities = async ({ prompt }, input) => {
  if (input.capabilities) {
    return;
  }

  /** @type {readonly NodeCapability[]} */
  const supported = Object.hasOwn(PLATFORM_CAPABILITIES, process.platform)
    ? PLATFORM_CAPABILITIES[
        /** @type {keyof typeof PLATFORM_CAPABILITIES} */ (process.platform)
      ]
    : [];
  const chosen = await prompt.multiselect({
    message: 'What does this node do? (change it later on the primary)',
    options: NODE_CAPABILITIES.filter(capability =>
      supported.includes(capability)
    ).map(capability => ({
      value: capability,
      hint: CAPABILITY_HINTS[capability],
    })),
    initialValues: supported.includes('agents') ? ['agents'] : [],
    required: false,
  });

  input.capabilities = /** @type {NodeCapability[]} */ (chosen);
};
