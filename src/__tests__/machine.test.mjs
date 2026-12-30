import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

const setup = import.meta.resolve('#test/machine.mjs');

const store = import.meta.resolve('#store/sqlite.mjs');

/** SQLite's own numbers for `PRAGMA synchronous`. */
const SYNCHRONOUS = { OFF: 0, FULL: 2 };

/** Prints what a test file would work with. */
const PROBE = `
import { statSync } from 'node:fs';
import { openSqliteStore } from '${store}';
const db = openSqliteStore({ path: ':memory:' });
const { synchronous } = await db.get('PRAGMA synchronous');
const { HOME, TMPDIR, VESPIARY_HOME, GIT_CONFIG_COUNT, XDG_CONFIG_HOME } =
  process.env;
console.log(JSON.stringify({ HOME, TMPDIR, VESPIARY_HOME, GIT_CONFIG_COUNT,
  XDG_CONFIG_HOME, synchronous, umask: process.umask(), mode: statSync(TMPDIR).mode & 0o777 }));
`;

it(
  "gives a test file its own home, temp folder and Git settings, not a job's",
  { skip: process.platform === 'win32' && 'the setup leaves Windows alone' },
  async () => {
    await using dir = await tempDirectory('vsp-machine-');
    const scratch = join(dir.path, 'scratch');
    await mkdir(scratch);
    await chmod(scratch, 0o770);
    await mkdir(join(scratch, '.git'));
    const env = {
      PATH: process.env.PATH,
      HOME: scratch,
      TMPDIR: scratch,
      VESPIARY_HOME: '/var/lib/vespiary',
      XDG_CONFIG_HOME: scratch,
      GIT_CONFIG_COUNT: '0',
    };
    /**
     * @param {string[]} args - Run Node under the system unit's mask.
     * @returns {string}
     */
    const run = (...args) =>
      execFileSync(
        '/bin/sh',
        [
          '-c',
          'umask 007 && exec "$@"',
          'sh',
          process.execPath,
          '--import',
          setup,
          ...args,
        ],
        { env, encoding: 'utf8' }
      );
    /**
     * @param {string} name - The probe's file name
     * @returns {Promise<{HOME: string, TMPDIR: string, VESPIARY_HOME?: string,
     * GIT_CONFIG_COUNT?: string, XDG_CONFIG_HOME?: string, umask: number, mode:
     * number, synchronous: number}>}
     */
    const probe = async name => {
      const file = join(dir.path, name);
      await writeFile(file, PROBE);
      return JSON.parse(run(file));
    };

    const test = await probe('probe.test.mjs');
    assert.equal(dirname(test.TMPDIR), scratch);
    assert.equal(test.mode, 0o700);
    assert.equal(dirname(test.HOME), test.TMPDIR);
    assert.equal(existsSync(test.TMPDIR), false);
    assert.equal(test.umask, 0o022);
    assert.equal(test.VESPIARY_HOME, undefined);
    assert.equal(test.XDG_CONFIG_HOME, undefined);
    assert.equal(test.GIT_CONFIG_COUNT, undefined);
    assert.equal(test.synchronous, SYNCHRONOUS.OFF);

    // What a test starts keeps the environment the test gave it.
    const started = await probe('started.mjs');
    assert.equal(started.umask, 0o007);
    assert.equal(started.synchronous, SYNCHRONOUS.FULL, 'the store is durable');
    assert.equal(started.HOME, scratch);
    assert.equal(started.VESPIARY_HOME, '/var/lib/vespiary');

    // Exercise both ancestry walks, including their refusals below TMPDIR.
    run(
      '--test',
      'src/executor/git-jail/__tests__/stays.test.mjs',
      'src/runners/claude/__tests__/install.test.mjs'
    );
  }
);
