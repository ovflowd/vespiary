import assert from 'node:assert/strict';
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { execFileAsync, runCommand } from '../process.mjs';
import { keepGroupOut, ownCommand, withoutGroupWrite } from '../umask.mjs';

/** A call that never returns has to fail here, not hang the run. */
const limits = {
  skip: process.platform === 'win32' && 'Windows has no umask',
  timeout: 60_000,
};

/**
 * @param {string} path
 * @returns {Promise<string>}
 */
const modeOf = async path => {
  const { mode } = await stat(path);

  return (mode & 0o777).toString(8);
};

/** Programs that end without reading their input can fail to get it. */
const READS = new Set([
  'reads-input',
  'not-executable',
  'no-interpreter',
  'nowhere',
]);

/** Every way a start can end, by the name of its program. */
const PROGRAMS = Object.freeze({
  works: ['#!/bin/sh\nprintf "%s|" "$@"; printf err >&2\n', 0o755],
  fails: ['#!/bin/sh\necho broken >&2; exit 3\n', 0o755],
  'ends-126': ['#!/bin/sh\necho no >&2; exit 126\n', 0o755],
  'ends-127': ['#!/bin/sh\necho no >&2; exit 127\n', 0o755],
  'not-executable': ['#!/bin/sh\necho ran\n', 0o644],
  'no-interpreter': ['#!/no/such/interpreter\n', 0o755],
  'reads-input': ['#!/bin/sh\ncat\n', 0o755],
  killed: ['#!/bin/sh\nkill -9 $$\n', 0o755],
  slow: ['#!/bin/sh\nexec sleep 60\n', 0o755],
});

describe('programs that a daemon with an agent user starts', limits, () => {
  /** @type {Awaited<ReturnType<typeof tempDirectory>>} */
  let temp;
  /** @type {Record<string, string>} */
  let env;
  let umask = 0;

  before(async () => {
    umask = process.umask(0o007);
    temp = await tempDirectory('umask-');
    for (const [name, [text, mode]] of Object.entries(PROGRAMS)) {
      const path = join(temp.path, 'bin', name);
      await mkdir(join(temp.path, 'bin'), { recursive: true });
      await writeFile(path, String(text));
      await chmod(path, Number(mode));
    }
    await mkdir(join(temp.path, 'bin/folder'));
    env = {
      PATH: `${join(temp.path, 'bin')}:${SYSTEM_PATH}`,
      HOME: temp.path,
    };
  });

  after(async () => {
    process.umask(umask);
    await temp[Symbol.asyncDispose]();
  });

  /**
   * One look at everything a caller can see of each program.
   *
   * @returns {Promise<Record<string, unknown>>}
   */
  const outcomes = async () => {
    /** @type {Record<string, unknown>} */
    const seen = {};
    for (const name of [...Object.keys(PROGRAMS), 'folder', 'nowhere']) {
      seen[name] = await runCommand(name, ['a b', '', '$(id) "*"'], {
        env,
        cwd: temp.path,
        input: READS.has(name) ? 'said' : undefined,
        timeoutMs: name === 'slow' ? 300 : undefined,
      });
    }
    const options = { env, cwd: temp.path };
    for (const [form, start] of Object.entries({
      'a list': () => execFileAsync('works', ['a b', ''], options),
      'no list': () => execFileAsync('works', options),
      'a failure': () => execFileAsync('ends-127', ['a'], options),
      'no program': () => execFileAsync('nowhere', options),
      'no right to run it': () => execFileAsync('not-executable', options),
    })) {
      const running = start();
      assert.ok(running.child, form);
      seen[`execFileAsync with ${form}`] = await running.catch(
        // Only the text of a start that failed has no command line in it.
        ({ code, message }) => (code === 127 ? { code } : { code, message })
      );
    }
    seen['by path'] = await runCommand(join(temp.path, 'bin/nowhere'), []);
    seen['no folder'] = await runCommand('works', [], {
      env,
      cwd: join(temp.path, 'gone'),
    });
    return seen;
  };

  it('changes nothing until the daemon asks for it', async () => {
    const args = ['--version'];
    assert.deepEqual(ownCommand('claude', args), ['claude', args]);
    const made = await runCommand('mkdir', ['-p', '.early/tool'], {
      env,
      cwd: temp.path,
    });
    assert.equal(made.code, 0, made.stderr);
    const mode = await modeOf(join(temp.path, '.early/tool'));
    assert.equal(mode, '770');
  });

  it('reports every outcome as before, and the group can write to nothing they make', async () => {
    const direct = await outcomes();
    assert.deepEqual(direct['execFileAsync with no list'], {
      stdout: '|',
      stderr: 'err',
    });
    keepGroupOut();
    const now = await outcomes();
    assert.deepEqual(now, direct);

    const script = 'mkdir -p "$0/tool" && : >"$0/tool/file"';
    const run = await runCommand('/bin/sh', ['-c', script, '.config'], {
      env,
      cwd: temp.path,
    });
    assert.equal(run.code, 0, run.stderr);
    await execFileAsync('/bin/sh', ['-c', script, '.cache'], {
      env,
      cwd: temp.path,
    });
    /** @type {string[]} */
    const modes = [];
    for (const name of ['.config', '.cache']) {
      for (const path of [name, `${name}/tool`, `${name}/tool/file`]) {
        const mode = await modeOf(join(temp.path, path));
        modes.push(`${path} ${mode}`);
      }
    }
    assert.deepEqual(modes, [
      '.config 750',
      '.config/tool 750',
      '.config/tool/file 640',
      '.cache 750',
      '.cache/tool 750',
      '.cache/tool/file 640',
    ]);
  });

  it('leaves the umask of the daemon alone, which job folders need', async () => {
    keepGroupOut();
    const running = runCommand('sleep', ['0.2'], { env });
    const path = join(temp.path, 'job');
    await mkdir(path);
    const mode = await modeOf(path);
    assert.equal(mode, '770');
    await running;
  });

  it('takes write access away under any umask, and gives none', async () => {
    /** @type {string[]} */
    const seen = [];
    for (const mask of [0o000, 0o002, 0o007, 0o022, 0o077]) {
      const own = process.umask(mask);
      const [command, args] = withoutGroupWrite('/bin/sh', ['-c', 'umask']);
      const { stdout } = await execFileAsync(command, args);
      process.umask(own);
      seen.push(String(stdout).trim());
    }
    assert.deepEqual(seen, ['0022', '0022', '0027', '0022', '0077']);
  });
});
