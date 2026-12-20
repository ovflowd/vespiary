/** @import {Finding} from '#src/review/contract.mjs' */

/** @type {[string, Finding['class'], number[]][]} */
export const chains = [
  [
    'nudge detection',
    'lease-retry-race',
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0],
  ],
  [
    'notification center',
    'draft-loss',
    [1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0, 1, 1],
  ],
  [
    'model popover',
    'stale-write',
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 0],
  ],
  ['review autopilot', 'logic', [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1]],
  ['typed requests', 'access-control', [1, 1, 0, 0, 0, 0, 1, 1, 1]],
  ['marketplace', 'logic', [1, 1, 1, 3, 2, 1, 1, 1]],
  ['failover', 'lease-retry-race', [1, 1, 1, 1, 1, 1, 1, 1]],
  ['terms', 'upgrade-break', [1, 1, 1, 1, 1, 1, 1]],
  ['account weights', 'logic', [1, 1, 1, 1, 1, 1, 1]],
];
