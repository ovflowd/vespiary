import { createUsageAccumulator } from '../../usage.mjs';

/** @import { LineParser, ProviderEvent, UsageEntry } from '../../types.d.ts' */

/**
 * Feeds a stream through a parser like the exec wrapper does.
 *
 * @param {LineParser} parse - The provider's line parser
 * @param {unknown[]} lines - Events, as objects or raw lines
 * @returns {{ events: ProviderEvent[], usage: UsageEntry[] }} The parsed events
 * and the summed usage
 */
export const parseStream = (parse, lines) => {
  const usage = createUsageAccumulator();
  /** @type {ProviderEvent[]} */
  const events = [];
  for (const line of lines) {
    const parsed = parse(
      typeof line === 'string' ? line : JSON.stringify(line)
    );
    if (!parsed) {
      continue;
    }
    usage.add(parsed.usage);
    events.push(parsed);
  }
  return { events, usage: usage.result() };
};
