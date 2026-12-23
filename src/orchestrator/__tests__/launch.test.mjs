import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  access,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { LAUNCHER_PATH } from '../launch.mjs';

const execFileAsync = promisify(execFile);

/**
 * Runs the launcher with a secret in its own environment, which the command
 * must not inherit.
 *
 * @param {string[]} args - Launcher arguments
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} Its exit code (0 when it died otherwise) and
 *   output
 */
const runLauncher = async args => {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [LAUNCHER_PATH, ...args],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          DAEMON_SECRET: 'leak',
        },
        timeout: 20_000,
      }
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure =
      /** @type {{ code?: unknown, stdout: string, stderr: string }} */ (error);
    return {
      code: typeof failure.code === 'number' ? failure.code : 0,
      stdout: failure.stdout,
      stderr: failure.stderr,
    };
  }
};

describe('orchestrator launcher', () => {
  /** @type {string} */
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-launch-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('takes write access for the group from what the command makes', async t => {
    if (process.platform === 'win32') {
      t.skip('umask');
      return;
    }
    const own = process.umask();
    t.after(() => process.umask(own));
    // Node.js hands this one to every program it starts.
    delete process.env.NODE_V8_COVERAGE;
    /** @type {string[]} */
    const seen = [];
    for (const umask of [0o007, 0o002, 0o077]) {
      process.umask(umask);
      const envFile = join(dir, `umask-${umask}.json`);
      await writeFile(envFile, '{}');
      const result = await runLauncher([
        envFile,
        process.execPath,
        '-e',
        `process.stdout.write(process.umask().toString(8) + ' ' + Object.entries(process.env).join())`,
      ]);
      seen.push(result.stdout);
    }

    assert.deepEqual(
      seen,
      ['27', '22', '77'].map(umask => `${umask} NODE_DISABLE_COMPILE_CACHE,1`)
    );
  });

  it('lets jobs go on writing in a shared clone where the command used Git', async t => {
    if (process.platform === 'win32') {
      t.skip('umask');
      return;
    }
    const own = process.umask(0o007);
    t.after(() => process.umask(own));
    const repo = join(dir, 'clone');
    const git = ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b.c'];
    await execFileAsync('git', ['init', '--quiet', '--shared=group', repo]);
    const envFile = join(dir, 'git.json');
    await writeFile(envFile, JSON.stringify({ PATH: process.env.PATH }));
    const result = await runLauncher([
      envFile,
      'git',
      ...git,
      'commit',
      '--quiet',
      '--allow-empty',
      '--message=one',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const names = await readdir(join(repo, '.git/objects'));
    const folders = names.filter(name => name.length === 2);
    assert.notEqual(folders.length, 0);
    for (const name of [...folders.map(id => `objects/${id}`), 'refs/heads']) {
      const { mode } = await stat(join(repo, '.git', name));
      assert.equal(mode & 0o020, 0o020, name);
    }
  });

  it("runs the command with exactly the env file's environment, deletes the file and passes the exit code", async () => {
    const envFile = join(dir, 'env.json');
    await writeFile(
      envFile,
      JSON.stringify({ VESPIARY_TOKEN: 'vsp_x', PATH: process.env.PATH }),
      { mode: 0o600 }
    );
    const result = await runLauncher([
      envFile,
      process.execPath,
      '-e',
      'process.stdout.write(JSON.stringify(Object.keys(process.env).sort())); process.exit(7)',
    ]);
    assert.equal(result.code, 7);
    const names = JSON.parse(result.stdout);
    assert.ok(names.includes('VESPIARY_TOKEN'));
    assert.ok(!names.includes('DAEMON_SECRET'));
    await assert.rejects(access(envFile), { code: 'ENOENT' });
  });

  it('reports a command that cannot start', async () => {
    const envFile = join(dir, 'env2.json');
    await writeFile(envFile, '{}', { mode: 0o600 });
    const result = await runLauncher([envFile, join(dir, 'no-such-agent')]);
    assert.equal(result.code, 127);
    assert.match(result.stderr, /isn't installed on/);
  });

  it('explains its usage', async () => {
    const result = await runLauncher([]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /usage/);
  });
});
