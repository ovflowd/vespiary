/** Where an orchestrator goes during an outage, for the daemon and its form. */

/** What the dashboard's switch and `--fallbacks auto` list, in this order. */
export const USUAL_FALLBACKS = ['claude', 'grok', 'codex'];

/**
 * The providers an orchestrator may move to: only listed ones, since most run
 * risky commands without asking first.
 *
 * @param {{ provider: string, fallbacks?: readonly string[] | null }} target
 * - The orchestrator's settings
 * @returns {string[]} The providers, in order
 */
export const fallbacksOf = ({ provider, fallbacks }) =>
  (fallbacks ?? []).filter(id => id !== provider);
