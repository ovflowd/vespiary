/** How long `waitUntil` polls before it gives up. */
export const WAIT_TIMEOUT_MS = 15_000;

/** Pause between two `waitUntil` polls. */
export const WAIT_INTERVAL_MS = 10;

/** The master key every test seals secrets with. */
export const TEST_KEY = Buffer.alloc(32, 7);

/** Node id of the services harness. */
export const TEST_NODE_ID = 'n_test';

/**
 * Git configuration that keeps the developer's own (signing, hooks, identity)
 * out of test repositories.
 */
export const ISOLATED_GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

/** `git -c` flags giving test commits a fixed author. */
export const GIT_IDENTITY = [
  '-c',
  'user.name=Test',
  '-c',
  'user.email=test@example.com',
];
