import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

import * as install from '#runners/claude/install.mjs';

import * as terms from '../terms.mjs';

let installed = 0;
// The real ones ask a daemon, and write to the system's folders.
mock.module('../terms.mjs', {
  namedExports: { ...terms, installTerms: async () => {} },
});
mock.module('#runners/claude/install.mjs', {
  namedExports: {
    ...install,
    runRunnerInstall: async () => {
      installed += 1;
    },
  },
});
const { cli, fakeBin, tempDir } = await import('./fixtures/cli.mjs');

const skip = process.platform !== 'linux' && 'runners need Linux';

describe('install runners on a host without the port rules', { skip }, () => {
  /** @type {Awaited<ReturnType<typeof tempDir>>} */
  let temp;
  const { PATH } = process.env;
  before(async () => {
    temp = await tempDir();
    mock.method(/** @type {any} */ (process), 'getuid', () => 0);
  });
  after(async () => {
    mock.restoreAll();
    process.env.PATH = PATH;
    await temp.cleanup();
  });

  it('installs them with a warning, as the units work without the rules, and says so with the plan', async () => {
    const bin = await fakeBin(temp.dir, {
      systemctl:
        'case "$1" in show) echo "+PAM -BPF_FRAMEWORK +UTMP" ;; *) echo "systemd 255 (255.4-1ubuntu8.19)" ;; esac',
      pkaction: "echo 'pkaction version 124'",
    });
    process.env.PATH = `${bin}:${PATH}`;
    const args = ['install', 'runners', '--instances', '1', '--home', temp.dir];
    const env = { PATH: process.env.PATH, HOME: temp.dir };
    const warning = /warning: systemd here does not apply SocketBindDeny=/;

    const plan = await cli([...args, '--print'], { env });
    assert.equal(plan.code, 0, plan.stderr);
    assert.equal(installed, 0);
    assert.match(plan.stderr, warning);
    assert.doesNotMatch(plan.stdout, /warning/);

    const { code, stdout, stderr } = await cli(args, { env });
    assert.equal(code, 0, stderr);
    assert.equal(installed, 1);
    assert.match(stderr, warning);
    assert.match(stdout, /1 Claude and 0 GitHub runner slot/);
  });
});
