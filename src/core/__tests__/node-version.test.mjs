import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempDisposable, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';

import { ROOT } from '#test/repo.mjs';

import { MIN_NODE_VERSION, nodeVersionOk } from '../node-version.mjs';
import { CLI_ENTRY } from '../shell.mjs';

const execFileAsync = promisify(execFile);
const AS_NODE_24 =
  '--import=data:text/javascript,Object.defineProperty(process.versions,"node",{value:"24.24.0"})';

it('compares Node versions against the minimum', () => {
  assert.equal(nodeVersionOk('26.13.0'), true);
  assert.equal(nodeVersionOk('26.12.1'), false);
  assert.equal(nodeVersionOk('27.0.0'), true);
  assert.equal(nodeVersionOk('24.24.0'), false);
});

it('is the minimum of the package and of the Windows installer', async () => {
  const minimum = `${MIN_NODE_VERSION.join('.')}.0`;
  const manifest = await readFile(join(ROOT, 'package.json'), 'utf8');
  const installer = await readFile(join(ROOT, 'scripts/install.ps1'), 'utf8');
  assert.equal(JSON.parse(manifest).engines.node, `>=${minimum}`);
  assert.ok(installer.includes(`-lt [version]'${minimum}'`));
});

it('refuses to run on an older Node.js before it touches anything, and says what to do', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-old-node-'));
  const service = `needs Node.js 26.13 or later, but ${process.execPath} is 24.24.0. Install Node.js 26 (https://nodejs.org/en/download). If you have it, repeat \`vespiary install service\` and \`sudo vespiary install system-updates\` with their options.`;
  const typed = `needs Node.js 26.13 or later, but this folder or shell uses 24.24.0 (${process.execPath}). Put the full path of a newer one in front: /path/to/node ${CLI_ENTRY}`;
  for (const [args, advice] of /** @type {[string[], string][]} */ ([
    [['init', '--non-interactive'], service],
    [['install', 'service', '--systemd-user', '--print'], service],
    [['install', 'agents', '--help'], typed],
    [['queue', '--help'], typed],
    [['--version'], typed],
    [[], typed],
  ])) {
    await assert.rejects(
      execFileAsync(process.execPath, [AS_NODE_24, CLI_ENTRY, ...args], {
        env: { PATH: process.env.PATH, VESPIARY_HOME: home.path },
      }),
      { code: 1, stdout: '', stderr: `vespiary: ${advice}\n` }
    );
  }
  const files = await readdir(home.path);
  assert.deepEqual(files, []);
});
