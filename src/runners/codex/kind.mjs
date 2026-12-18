import { z } from 'zod';

import { LIVE_SLOT_STATES } from '../constants.mjs';
import { CODEX_MIN_VERSION } from './constants.mjs';

/**
 * @import {
 *   KindArgsInput,
 *   RunnerKind,
 *   RunnersSettings,
 * } from '../types.d.ts'
 */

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
  manifest: 'own',
  serves: 'its paired devices cannot reach this host',
  repeatAlerts: false,
  minVersion: CODEX_MIN_VERSION,
  title: 'Codex remote control (one ChatGPT login per instance, experimental)',
  options: codexOptions,
  mcp: true,
  unit: 'instance',
  work: 'Codex turn',
  // A running server may be in the middle of turns at any time.
  liveStates: [...LIVE_SLOT_STATES, 'running', 'degraded'],
  // Turns run inside the server, so whatever stops it ends them.
  endingActions: ['stop', 'drain', 'restart'],
  restartLabel: 'Restart',
  // The server reads its launch, config and MCP access when it starts.
  restartForOptions: true,
  slotLogsOnly: false,
  // Each instance signs in to ChatGPT on its own.
  secret: null,
  signIn:
    'sign each instance in to ChatGPT with vespiary runners login <pool>/<n>',
  removal:
    "Its node resets every instance: their ChatGPT logins, Codex threads and files are deleted, and their MCP tokens are revoked. Paired devices lose access; revoke them in the Codex app's device list too.",
  shrinkResets: 'their ChatGPT login, paired devices and files are deleted',
  /**
   * Why a Codex pool cannot be added or started: it is experimental and
   * off until `runners.codex.enabled`.
   *
   * @param {RunnersSettings} settings - The runners section
   * @returns {string | null} The reason, or null when it can
   */
  disabled(settings) {
    return settings.codex.enabled
      ? null
      : 'Codex runners are experimental and off (vespiary config set runners.codex.enabled true; docs/runners.md)';
  },
  ending:
    'ends the Codex turns of {n} running instance(s): the app-server lets them finish for up to 5 minutes, the foreground mode ends them at once, and paired devices lose the instance until it runs again',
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
