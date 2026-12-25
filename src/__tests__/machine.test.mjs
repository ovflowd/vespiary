import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  chmod,
  constants,
  mkdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { tempDirectory } from '#test/temp.mjs';

const setup = pathToFileURL(
  join(import.meta.dirname, 'fixtures', 'machine.mjs')
).href;

/** Prints what a test file would work with. */
const PROBE = `
const { HOME, TMPDIR, VESPIARY_HOME, GIT_CONFIG_COUNT, XDG_CONFIG_HOME } =
  process.env;
console.log(JSON.stringify({ HOME, TMPDIR, VESPIARY_HOME, GIT_CONFIG_COUNT,
  XDG_CONFIG_HOME, umask: process.umask() }));
`;

it(
  "gives a test file its own home, temp folder and Git settings, not a job's",
  { skip: process.platform === 'win32' && 'the setup leaves Windows alone' },
  async () => {
    await using dir = await tempDirectory('vsp-machine-');
    const scratch = join(dir.path, 'scratch');
    await mkdir(scratch);
    // As a job's scratch folder: its group can rename what is in it.
    await chmod(scratch, 0o770);
    const env = {
      PATH: process.env.PATH,
      HOME: scratch,
      TMPDIR: scratch,
      VESPIARY_HOME: '/var/lib/vespiary',
      XDG_CONFIG_HOME: scratch,
      GIT_CONFIG_COUNT: '0',
    };
    /** @param {string} name - The probe's file name */
    const probe = async name => {
      const file = join(dir.path, name);
      await writeFile(file, PROBE);
      const out = execFileSync(process.execPath, ['--import', setup, file], {
        env,
        encoding: 'utf8',
      });
      return JSON.parse(out);
    };

    const test = await probe('probe.test.mjs');
    const writable = await Promise.all(
      ['/tmp', '/var/tmp'].map(async folder => {
        try {
          await access(folder, constants.W_OK);
          return existsSync(join(folder, '.git')) ? null : folder;
        } catch {
          return null;
        }
      })
    );
    const scratchPath = await realpath(scratch);
    assert.equal(test.TMPDIR, writable.find(Boolean) ?? scratchPath);
    const tempPath = await realpath(test.TMPDIR);
    assert.equal(dirname(test.HOME), tempPath);
    assert.match(test.HOME, /\/vsp-user-\w+$/);
    assert.equal(test.umask, 0o022);
    assert.equal(test.VESPIARY_HOME, undefined);
    assert.equal(test.XDG_CONFIG_HOME, undefined);
    assert.equal(test.GIT_CONFIG_COUNT, undefined);

    // What a test starts keeps the environment the test gave it.
    const started = await probe('started.mjs');
    assert.equal(started.HOME, scratch);
    assert.equal(started.VESPIARY_HOME, '/var/lib/vespiary');
  }
);
