import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { reviewInvocation } from '../review-install.mjs';

for (const proc of ['fresh proc mount', 'denied proc mount']) {
  it(
    `uses bubblewrap for standalone npm installs when setpriv lacks Landlock with ${proc}`,
    {
      skip: process.platform !== 'linux',
    },
    async () => {
      await using fixture = await tempDirectory('vespiary-review-invocation-');
      const cwd = join(fixture.path, 'project');
      const scratch = join(fixture.path, 'scratch');
      const bin = join(fixture.path, 'sandbox-tools');
      for (const dir of [cwd, scratch, bin]) {
        await mkdir(dir);
      }
      await writeFile(join(bin, 'setpriv'), '#!/bin/sh\necho usage\n', {
        mode: 0o700,
      });
      const bwrap =
        proc === 'denied proc mount'
          ? `#!/bin/sh
case "$*" in
  *"--proc /proc"*) echo "Can't mount proc on /proc" >&2; exit 1 ;;
  *"--tmpfs /proc --remount-ro /proc"*) exit 0 ;;
  *) exit 2 ;;
esac
`
          : '#!/bin/sh\nexit 0\n';
      await writeFile(join(bin, 'bwrap'), bwrap, {
        mode: 0o700,
      });

      const invocation = await reviewInvocation(cwd, scratch, bin);
      assert.equal(invocation.command, 'bwrap');
      assert.equal(invocation.env.NODE_OPTIONS, undefined);
      assert.deepEqual(invocation.args, [
        '--die-with-parent',
        '--unshare-user',
        '--unshare-pid',
        '--new-session',
        '--cap-drop',
        'ALL',
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        ...(proc === 'denied proc mount'
          ? ['--tmpfs', '/proc', '--remount-ro', '/proc']
          : ['--proc', '/proc']),
        '--bind',
        cwd,
        cwd,
        '--bind',
        invocation.env.HOME,
        invocation.env.HOME,
        '--',
        'npm',
        'ci',
        '--include=dev',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--prefix',
        cwd,
      ]);
    }
  );
}

it(
  'confines standalone dependency links without setpriv Landlock or bubblewrap',
  {
    skip: process.platform !== 'linux',
  },
  async t => {
    for (const name of [
      'direct write',
      'linked write',
      'unsupported architecture',
    ]) {
      await t.test(name, async subtest => {
        if (name === 'unsupported architecture') {
          const { arch } = process;
          subtest.after(() => {
            Object.defineProperty(process, 'arch', { value: arch });
          });
          Object.defineProperty(process, 'arch', { value: 'ia32' });
        }
        await using fixture = await tempDirectory('vespiary-review-links-');
        const cwd = join(fixture.path, 'project');
        const scratch = join(fixture.path, 'scratch');
        const bin = join(fixture.path, 'bin');
        const outside = join(fixture.path, 'outside');
        for (const dir of [cwd, scratch, bin]) {
          await mkdir(dir);
        }
        await writeFile(outside, 'original');
        await writeFile(join(bin, 'setpriv'), '#!/bin/sh\necho usage\n', {
          mode: 0o700,
        });
        await writeFile(join(bin, 'bwrap'), '#!/bin/sh\nexit 1\n', {
          mode: 0o700,
        });
        const { command, args, env } = await reviewInvocation(
          cwd,
          scratch,
          bin
        );
        const restricted = command === 'npm';
        if (name === 'unsupported architecture') {
          assert.equal(command, 'npm');
        }
        if (restricted) {
          assert.match(env.NODE_OPTIONS, /^--permission /);
        } else {
          assert.equal(command, '/usr/bin/python3');
          assert.equal(env.NODE_OPTIONS, undefined);
        }
        await writeFile(
          join(bin, 'npm'),
          `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
fs.writeFileSync(process.env.HOME + '/cache-file', 'cache');
fs.mkdirSync('node_modules');
fs.writeFileSync('checker', 'installed');
const linkChecker = () => fs.symlinkSync('../checker', 'node_modules/checker');
const linkOutside = () => fs.symlinkSync('../outside', 'escape');
if (${restricted}) {
  const denied = {code: 'ERR_ACCESS_DENIED'};
  assert.throws(linkChecker, denied);
  assert.throws(linkOutside, denied);
  assert.throws(() => fs.writeFileSync('../outside', 'changed'), denied);
} else {
  linkChecker();
  linkOutside();
  assert.throws(() => fs.writeFileSync('${name === 'linked write' ? 'escape' : '../outside'}', 'changed'), {code: 'EACCES'});
}
`,
          { mode: 0o700 }
        );
        const result = await runCommand(command, args, { cwd, env });
        assert.equal(result.code, 0, result.error ?? result.stderr);
        const installed = await readFile(
          join(cwd, restricted ? 'checker' : 'node_modules/checker'),
          'utf8'
        );
        assert.equal(installed, 'installed');
        const contents = await readFile(outside, 'utf8');
        assert.equal(contents, 'original');
      });
    }
  }
);
