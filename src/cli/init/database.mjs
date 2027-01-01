import { join } from 'node:path';

import { SQLITE_FILE_NAME } from '#config/constants.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { isRoot } from '#core/owners.mjs';

import { POSTGRES_URL } from '../constants.mjs';
import {
  checkLocalDatabase,
  linuxFamily,
  localStoreUrl,
  setupCommand,
} from '../local-postgres.mjs';
import { initConfigFile } from './config-file.mjs';

/** @import { CommandContext, InitInput } from '../types.d.ts' */

/** Why SQLite or PostgreSQL, per distribution Vespiary sets the latter up on. */
const DATABASE_HINTS = /** @type {const} */ ({
  debian: 'recommended; set up with a command that shows each step',
  arch: 'its big upgrades need a step by hand (pg_upgrade)',
});

/**
 * Accepts a PostgreSQL URL or a value reference.
 *
 * @param {string | undefined} value - The answer
 * @returns {string | undefined} The problem, or undefined when valid
 */
export const postgresUrl = value =>
  value && POSTGRES_URL.test(value)
    ? undefined
    : 'postgres://..., env:NAME or file:/path';

/**
 * Takes the PostgreSQL of this machine once it is ready, saying how to make it
 * so. Leaves the store unset when the answer is SQLite after all.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
const askLocalDatabase = async ({ prompt }, input) => {
  const url = localStoreUrl();

  for (;;) {
    const { problem, used } = await checkLocalDatabase(url);

    if (!problem && !used) {
      input.store = { driver: 'postgres', url };

      return;
    }

    if (problem) {
      prompt.warn(problem);
      const { command, lists } = await setupCommand();
      prompt.note(
        command,
        lists
          ? 'Run this in another terminal, then the steps it lists as root'
          : 'Run this in another terminal: it shows each step first'
      );
    } else {
      prompt.warn(
        "this machine's database already holds an installation. If this one replaces it, with its master.key, run vespiary init --store postgres"
      );
    }

    const next = await prompt.select({
      message: 'PostgreSQL',
      options: [
        { value: 'again', label: 'Check again' },
        { value: 'sqlite', label: 'Use SQLite instead' },
      ],
      initialValue: 'again',
    });

    if (next === 'sqlite') {
      return;
    }
  }
};

/**
 * Asks where a new installation keeps its data: PostgreSQL first where Vespiary
 * can set it up and nothing has to be done by hand later, SQLite elsewhere. An
 * installation that exists is never asked: its data would not come along, which
 * is what `vespiary store move` is for.
 *
 * @param {CommandContext} ctx - The command context
 * @param {InitInput} input - Filled in place
 * @returns {Promise<void>}
 */
export const askDatabase = async (ctx, input) => {
  const { prompt, io } = ctx;
  const home = String(input.home);
  const chosen =
    input.store ?? input.file?.bootstrap.store ?? io.env.VESPIARY_STORE_URL;

  if (
    input.cluster !== 'standalone' ||
    chosen ||
    pathExistsSync(initConfigFile(home, io.env)) ||
    pathExistsSync(join(home, SQLITE_FILE_NAME))
  ) {
    return;
  }

  // As root there is no user of the daemon's own to give a database to.
  const system = await linuxFamily();
  const family = isRoot() ? null : system;
  const database = await prompt.select({
    message: 'Where should Vespiary keep its data?',
    options: family
      ? [
          {
            value: 'postgres',
            label: 'PostgreSQL on this machine',
            hint: DATABASE_HINTS[family],
          },
          {
            value: 'sqlite',
            label: 'SQLite',
            hint: 'a file, nothing to set up',
          },
        ]
      : [
          { value: 'sqlite', label: 'SQLite', hint: 'recommended here' },
          {
            value: 'url',
            label: 'PostgreSQL',
            hint: 'a server you set up and update yourself',
          },
        ],
    initialValue: family === 'debian' ? 'postgres' : 'sqlite',
  });

  if (database === 'postgres') {
    await askLocalDatabase(ctx, input);
  }

  if (database === 'url') {
    const url = await prompt.text({
      message:
        'PostgreSQL URL (env:NAME keeps the password out of config.yaml)',
      placeholder: 'env:VESPIARY_STORE_URL',
      validate: postgresUrl,
    });

    input.store = { driver: 'postgres', url };
  }
};
