// The program the adapter is given as Claude Code. The adapter is outside code
// that builds the CLI's arguments itself and changes often, so each start is
// checked here: what is not expected does not run.

import { writeFileSync } from 'node:fs';

import { GUARD_ENV } from './constants.mjs';

/**
 * @typedef {object} Policy
 * @property {string} cli - The real CLI, as an absolute path
 * @property {string} mode - The permission mode of the run
 * @property {string} [settings] - Its settings file
 * @property {string} [mcpConfig] - Its MCP file
 * @property {string[]} addDirs - The folders it may add
 * @property {string} [nodeOptions] - What the SDK takes out of the environment
 * @property {string} report - Where a refusal is written for the bridge
 */

const SWITCHES = new Set([
  '--verbose',
  '--strict-mcp-config',
  '--include-partial-messages',
  '--await-initialize',
  '--replay-user-messages',
  '--allow-dangerously-skip-permissions',
]);

const VALUES = new Set([
  '--output-format',
  '--input-format',
  '--thinking',
  '--thinking-display',
  '--max-thinking-tokens',
  '--effort',
  '--model',
  '--resume',
  '--session-id',
  '--tools',
  '--disallowedTools',
  '--setting-sources',
  '--permission-mode',
  '--permission-prompt-tool',
  '--initialize-fields',
  '--settings',
  '--mcp-config',
  '--add-dir',
]);

/** What may come over stdin, where it cannot be checked: never the settings. */
const OVER_STDIN = new Set(['disallowedTools', 'additionalDirectories']);

/**
 * @param {string[]} args - The arguments
 * @returns {{ flag: string, value: string }[]} Each flag with its value, empty
 * for a switch
 */
const readArgs = args => {
  const read = [];
  for (let index = 0; index < args.length; index++) {
    const equals = args[index].indexOf('=');
    const flag = equals === -1 ? args[index] : args[index].slice(0, equals);
    const known = SWITCHES.has(flag) || VALUES.has(flag);
    let value = equals === -1 ? '' : args[index].slice(equals + 1);
    if (equals === -1 && VALUES.has(flag)) {
      value = args[++index] ?? '';
    } else if (equals === -1 && args[index + 1] === '') {
      // The SDK passes an extra argument without a value as an empty one.
      index++;
    }
    if (!known || (SWITCHES.has(flag) && value)) {
      throw new Error(`unexpected argument ${flag}`);
    }
    read.push({ flag, value });
  }

  return read;
};

/**
 * Checks the arguments the adapter starts Claude Code with: only the user's
 * settings, strict MCP, Vespiary's settings and MCP files, and no wider
 * permissions than the run's. The mode it starts in is set to the run's, as
 * the adapter takes it from the checkout's own settings.
 *
 * @param {string[]} args - What the adapter passes
 * @param {Policy} policy - What this run may have
 * @returns {string[]} What the CLI gets
 * @throws {Error} For anything else, naming it
 */
export const guardArgs = (args, policy) => {
  const read = readArgs(args);
  /** @param {string} flag - A flag
   * @returns {string[]} Every value it was given */
  const values = flag =>
    read.filter(item => item.flag === flag).map(item => item.value);
  /** @param {string} flag - A flag
   * @param {string | undefined} expected - Its one value, none if not given */
  const only = (flag, expected) => {
    const given = values(flag);
    const wanted = expected === undefined ? [] : [expected];
    if (
      given.length !== wanted.length ||
      given.some((value, index) => value !== wanted[index])
    ) {
      throw new Error(`unexpected ${flag}`);
    }
  };

  only('--input-format', 'stream-json');
  only('--output-format', 'stream-json');
  only('--setting-sources', 'user');
  only('--strict-mcp-config', '');
  only('--settings', policy.settings);
  only('--mcp-config', policy.mcpConfig);

  if (
    policy.mode !== 'bypassPermissions' &&
    values('--allow-dangerously-skip-permissions').length
  ) {
    throw new Error('the adapter allows bypassing permissions');
  }
  if (values('--permission-prompt-tool').some(value => value !== 'stdio')) {
    throw new Error('unexpected --permission-prompt-tool');
  }
  if (values('--add-dir').some(dir => !policy.addDirs.includes(dir))) {
    throw new Error('unexpected --add-dir');
  }
  const stdin = values('--initialize-fields').flatMap(list => list.split(','));
  if (stdin.some(field => !OVER_STDIN.has(field))) {
    throw new Error('the adapter sends settings where they cannot be checked');
  }

  return [
    ...read
      .filter(item => item.flag !== '--permission-mode')
      .flatMap(({ flag, value }) => (value ? [flag, value] : [flag])),
    '--permission-mode',
    policy.mode,
  ];
};

/**
 * Replaces this process with the CLI, once its arguments are checked. Anything
 * else the adapter runs it for, such as `auth status` in the checkout without
 * the isolation flags, is refused.
 *
 * @returns {void}
 */
const main = () => {
  const { [GUARD_ENV]: encoded = '', ...env } = process.env;
  /** @type {Policy} */
  const policy = JSON.parse(encoded);

  try {
    const args = guardArgs(process.argv.slice(2), policy);
    process.execve?.(policy.cli, [policy.cli, ...args], {
      .../** @type {Record<string, string>} */ (env),
      ...(policy.nodeOptions && { NODE_OPTIONS: policy.nodeOptions }),
    });
  } catch (error) {
    process.exitCode = 2;
    // Only a refused session says why the adapter did not run the job.
    if (process.argv.includes('--input-format')) {
      const reason = /** @type {Error} */ (error).message;
      writeFileSync(policy.report, reason);
      process.stderr.write(
        `[vespiary] refused to start Claude Code: ${reason}\n`
      );
    }
  }
};

if (import.meta.main) {
  main();
}
