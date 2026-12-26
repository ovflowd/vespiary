import assert from 'node:assert/strict';

import { defaultSettings } from '#config/settings.mjs';

/** @import { BuildOptions, Invocation } from '../../types.d.ts' */

export const TOKEN = 'vsp_agent_secret';
export const MCP = { url: 'http://127.0.0.1:7777/mcp', token: TOKEN };

export const LOGIN_ACCOUNT = {
  id: 'acc_1',
  authKind: /** @type {const} */ ('cli_login'),
  secret: null,
  home: '/acc/acc_1',
};

/**
 * Build options of a swarm job, with the MCP target and default settings.
 *
 * @param {Record<string, unknown>} [overrides] - Fields to replace; always
 * includes `settings`
 * @returns {BuildOptions} The options
 */
export const buildOptions = (overrides = {}) =>
  /** @type {BuildOptions} */ (
    /** @type {unknown} */ ({
      cwd: '/work/tree',
      allProviders: defaultSettings().providers,
      model: null,
      mode: /** @type {'rw' | 'ro'} */ ('rw'),
      promptFile: '/jobs/j_1/prompt.md',
      resultFile: '/jobs/j_1/result.md',
      mcp: MCP,
      gateCommand: null,
      filesDir: '/jobs/j_1',
      writableRoots: ['/jobs/j_1/scratch', '/repos/demo/.git'],
      account: null,
      detected: { installed: true, version: '2.1.295' },
      ...overrides,
    })
  );

/**
 * What the orchestrator's `prepare()` hands a builder: no prompt file, the
 * prompt as text.
 *
 * @param {string} id - The provider
 * @returns {BuildOptions} The options
 */
export const orchestratorOptions = id => {
  const all = defaultSettings().providers;
  return buildOptions({
    cwd: '/v/orchestrator',
    settings: all[/** @type {keyof typeof all} */ (id)],
    promptFile: undefined,
    resultFile: undefined,
    filesDir: '/v/orchestrator/.files',
    writableRoots: undefined,
    gateCommand: ['/usr/bin/node', '/v/bin.js', 'gate'],
    approvalTimeoutSec: 900,
    account: LOGIN_ACCOUNT,
    initialPrompt: 'Resume your loop.',
  });
};

/**
 * Asserts the MCP token is not on the command line.
 *
 * @param {string[]} args - The invocation's arguments
 * @returns {void}
 */
export const noSecretIn = args =>
  assert.ok(
    !args.join(' ').includes(TOKEN),
    `token leaked into argv: ${args.join(' ')}`
  );

/**
 * The JSON content of the config file a flag points at.
 *
 * @param {Invocation} run - The invocation
 * @param {string} flag - The flag whose value is the file's path
 * @returns {any} The parsed file
 */
export const settingsOf = (run, flag) => {
  const file = run.files.find(
    entry => entry.path === run.args[run.args.indexOf(flag) + 1]
  );
  assert.ok(file, `${flag} file is written`);
  return JSON.parse(file.content);
};
