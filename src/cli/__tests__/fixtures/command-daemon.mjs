import assert from 'node:assert/strict';
import { after, before } from 'node:test';

import { createAuthModule } from '#api/auth/index.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createMessagingModule } from '#messaging/index.mjs';
import { createPlatform as createMemoryPlatform } from '#messaging/platforms/memory.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './cli.mjs';

/** @import { CliResult } from './cli.mjs' */
/** @import { Platform, PlatformOptions } from '#messaging/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Record<string, string>} */
let env;
/** @type {ReturnType<typeof createMemoryPlatform> | undefined} */
let telegram;

/**
 * A Telegram adapter whose start fails the way a rejected bot token does: it
 * reports `error` and returns, so the hub keeps it as the channel's platform
 * and its group and member lists come back empty.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
function rejectedTelegram(options) {
  const platform = createMemoryPlatform(options);
  telegram = platform;
  // The memory platform keeps its state in private fields, so its methods
  // are overridden on the instance instead of on a copy.
  return Object.assign(platform, {
    platform: 'telegram',
    async start() {
      platform.memory.setStatus('error', 'getMe: 404 Not Found');
    },
    listGroups: async () => [],
    listMembers: async () => [],
  });
}

/**
 * Runs a command against the test daemon and expects exit code 0.
 * @param {string[]} args
 * @param {{ stdin?: string, env?: Record<string, string> }} [options]
 * @returns {Promise<CliResult>}
 */
async function ok(args, options = {}) {
  const result = await cli(args, {
    env: { ...env, ...options.env },
    stdin: options.stdin,
    cwd: d.home,
  });
  assert.equal(result.code, 0, `vespiary ${args.join(' ')}\n${result.stderr}`);
  return result;
}

/**
 * Runs a command with `--json` and returns the parsed output.
 * @param {string[]} args
 * @param {{ stdin?: string, env?: Record<string, string> }} [options]
 * @returns {Promise<any>}
 */
async function json(args, options) {
  const result = await ok([...args, '--json'], options);
  return result.json();
}

/**
 * `vespiary config get <path> --json` → the value.
 * @param {string} path
 * @returns {Promise<any>}
 */
async function setting(path) {
  const entry = await json(['config', 'get', path]);
  return entry.value;
}

/**
 * Runs a command that must fail and returns its stderr.
 * @param {string[]} args
 * @param {{ stdin?: string }} [options]
 * @returns {Promise<string>}
 */
async function fails(args, options = {}) {
  const result = await cli(args, { env, stdin: options.stdin, cwd: d.home });
  assert.notEqual(
    result.code,
    0,
    `vespiary ${args.join(' ')} should fail\n${result.stdout}`
  );
  return result.stderr;
}

before(async () => {
  d = await startTestDaemon({
    modules: [
      createAuthModule(),
      createClusterModule(),
      createMessagingModule({
        factories: {
          telegram: rejectedTelegram,
          whatsapp: createMemoryPlatform,
        },
      }),
    ],
  });
  env = {
    VESPIARY_SOCKET: d.socket,
    OPENAI_KEY: 'sk-test-openai-123',
    TG_TOKEN: '123456:telegram-token',
  };
});

after(async () => {
  await d.stop();
});

export { d, env, fails, json, ok, setting, telegram };
