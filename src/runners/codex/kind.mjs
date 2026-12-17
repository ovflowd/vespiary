import { z } from 'zod';

import { CODEX_MIN_VERSION } from './constants.mjs';

/** @import { KindArgsInput, RunnerKind } from '../types.d.ts' */

/**
 * How an instance's server runs:
 *
 * `app-server` runs `codex app-server --remote-control --listen unix://`,
 * what Codex's own daemon launches. It binds the control socket under
 * CODEX_HOME, so `codex remote-control pair` reaches it, and SIGINT drains
 * running turns. `--remote-control` is a hidden flag that may change in any
 * release. `foreground` runs `codex remote-control --no-daemon --json`, the
 * documented foreground mode. Its socket is private, so `pair` cannot reach
 * it, and SIGINT ends running turns at once.
 */
export const CODEX_LAUNCHES = /** @type {const} */ ([
  'app-server',
  'foreground',
]);

const codexOptions = z.strictObject({
  launch: z.enum(CODEX_LAUNCHES).default('app-server'),
});

/**
 * Codex remote control, experimental: each slot is one `codex` server as its
 * own user with its own CODEX_HOME, signed in to one ChatGPT account and
 * reachable by the devices paired with it. It is no pool: nothing spreads
 * sessions across slots, and every slot needs its own sign-in and pairing.
 *
 * @type {RunnerKind & Required<Pick<RunnerKind, 'orchestratorArgs' | 'slotArgs'>>}
 */
export const codexKind = {
  id: 'codex',
  provider: 'codex',
  experimental: true,
  shape: 'standalone',
  serves: 'its paired devices cannot reach this host',
  repeatAlerts: false,
  minVersion: CODEX_MIN_VERSION,
  title: 'Codex remote control (one ChatGPT login per instance, experimental)',
  options: codexOptions,
  mcp: true,
  /**
   * Codex has no orchestrator.
   *
   * @returns {string[]} No flags
   */
  orchestratorArgs() {
    return [];
  },
  /**
   * One instance's server flags. The MCP server and the shell's environment
   * policy come from the config.toml the daemon writes, not from `-c`, which
   * Codex deprecates.
   *
   * @param {KindArgsInput & { slot: number }} input - The pool and options
   * @returns {string[]} The flags
   */
  slotArgs({ options }) {
    if (options.launch === 'foreground') {
      return ['remote-control', '--no-daemon', '--json'];
    }

    return ['app-server', '--remote-control', '--listen', 'unix://'];
  },
};
