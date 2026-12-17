import { parseOpencodeLine } from '../opencode/parser.mjs';

/** @import { LineParser } from '../types.d.ts' */

/**
 * OpenCode's parser with every cost set to zero: a model on the node's own
 * GPU spends no money, and "free" reads better in usage than "not reported".
 *
 * @type {LineParser}
 */
export const parseLocalLine = line => {
  const event = parseOpencodeLine(line);
  if (!event?.usage) {
    return event;
  }

  return {
    ...event,
    usage: {
      ...event.usage,
      entries: event.usage.entries.map(entry => ({ ...entry, costUsd: 0 })),
    },
  };
};
