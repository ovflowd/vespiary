import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Where `machine.mjs` puts the stand-ins for the agent CLIs of the machine, in
 * the temp folder it gives the test.
 */
export const AGENT_CLIS = join(tmpdir(), 'agent-clis');

/** For a test that builds a PATH of its own: the system's, without them. */
export const SYSTEM_PATH = `${AGENT_CLIS}:/usr/bin:/bin`;

/**
 * How long a test waits on another process before it gives up, whether it
 * polls with `waitUntil` or waits for the process to say it is ready.
 */
export const WAIT_TIMEOUT_MS = 15_000;

/** Pause between two `waitUntil` polls. */
export const WAIT_INTERVAL_MS = 10;

/** Leave time for a pong under test load while keeping heartbeat tests fast. */
export const TEST_TUNNEL_PING_MS = 1_000;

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
