import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { it } from 'node:test';

import { AGENTS } from '#providers/install-plan.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { AGENT_CLIS as STAND_INS } from '#test/constants.mjs';
import { tempDirectory } from '#test/temp.mjs';

const setup = import.meta.resolve('#test/machine.mjs');

const store = import.meta.resolve('#store/sqlite.mjs');

const detector = import.meta.resolve('#providers/detector.mjs');

const registry = import.meta.resolve('#providers/registry.mjs');

/** Every program Vespiary runs as an agent or a local model server. */
const AGENT_CLIS = [
  ...Object.values(AGENTS).map(agent => agent.binary),
  ...Object.values(LOCAL_RUNTIMES).map(runtime => runtime.command),
];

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

/**
 * Starts each agent CLI by name, then asks every provider what is installed, as
 * a daemon does. Local servers are pointed at a closed port.
 */
const DETECT = `
import { spawnSync } from 'node:child_process';
import { createDetector } from '${detector}';
import { listProviders } from '${registry}';
for (const name of ${JSON.stringify(AGENT_CLIS)}) {
  spawnSync(name, ['--version']);
}
const closed = { url: 'http://127.0.0.1:9' };
const { detect } = createDetector();
const installed = await Promise.all(
  listProviders().map(async ({ id }) => {
    const found = await detect(id, { ollama: closed, mlx: closed });
    return [id, found.installed];
  })
);
console.log(JSON.stringify(installed));
`;

/** Prints the errors from starting each of the programs in `argv`. */
const START = `
import { spawnSync } from 'node:child_process';
console.log(JSON.stringify(process.argv.slice(2).map(
  name => [name, spawnSync(name, ['--version']).error?.code ?? null]
)));
`;

it(
  'never starts an agent CLI that the machine has installed',
  { skip: process.platform === 'win32' && 'the setup leaves Windows alone' },
  async () => {
    await using dir = await tempDirectory('vsp-machine-');
    const installed = join(dir.path, 'installed');
    const started = join(dir.path, 'started');
    await mkdir(installed);
    for (const name of AGENT_CLIS) {
      await writeFile(
        join(installed, name),
        `#!/bin/sh\necho ${name} >> '${started}'\n`,
        { mode: 0o700 }
      );
    }
    const file = join(dir.path, 'clis.test.mjs');
    await writeFile(file, DETECT);

    const output = execFileSync(process.execPath, ['--import', setup, file], {
      env: { PATH: `${installed}:${process.env.PATH}`, TMPDIR: dir.path },
      encoding: 'utf8',
    });

    const ran = existsSync(started) ? readFileSync(started, 'utf8') : '';
    assert.equal(ran, '', 'a CLI of the machine was started');
    for (const [id, found] of JSON.parse(output)) {
      assert.equal(found, false, `${id} is as on a machine without it`);
    }
  }
);

it(
  'finds no agent CLI that the machine lacks',
  { skip: process.platform === 'win32' && 'the setup leaves Windows alone' },
  async () => {
    await using dir = await tempDirectory('vsp-machine-');
    const file = join(dir.path, 'lacking.test.mjs');
    await writeFile(file, START);
    const folders = [
      ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
      '/usr/bin',
      '/bin',
      dirname(process.execPath),
    ].filter(folder => folder !== STAND_INS);
    const lacking = AGENT_CLIS.filter(
      name => !folders.some(folder => existsSync(join(folder, name)))
    );

    const output = execFileSync(
      process.execPath,
      ['--import', setup, file, ...lacking],
      { env: { PATH: process.env.PATH, TMPDIR: dir.path }, encoding: 'utf8' }
    );

    assert.deepEqual(
      JSON.parse(output),
      lacking.map(name => [name, 'ENOENT'])
    );
  }
);
