import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { folderCheck } from '#cluster/files/doctor.mjs';
import { rootProblem, relativeSegments } from '#cluster/files/guard.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { launchAgent, logonTask } from '../desktop.mjs';
import { serviceCheck } from '../doctor/desktop.mjs';
import { cli } from './fixtures/cli.mjs';

const settings = {
  node: '/opt/homebrew/bin/node',
  home: '/User & Me',
  entry: '/bin/vespiary.mjs',
  logs: '/Logs',
  start: true,
  user: 'PC\\Me',
};

it('renders a login agent with Homebrew and a least privilege logon task', async () => {
  const agent = await readFile(
    new URL('desktop.plist', import.meta.url),
    'utf8'
  );
  const task = await readFile(new URL('desktop.xml', import.meta.url), 'utf8');
  assert.equal(launchAgent(settings), agent.replaceAll('\r\n', '\n'));
  assert.equal(logonTask(settings), task.replaceAll('\r\n', '\n'));
});

it('checks inbox writes and names inaccessible shares with consent instructions', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
  const ok = await folderCheck(
    { name: 'in', path: dir.path, mode: 'inbox' },
    'win32'
  );
  assert.equal(ok.status, 'ok');
  const missing = await folderCheck(
    { name: 'docs', path: join(dir.path, 'Documents'), mode: 'read' },
    'darwin'
  );
  assert.equal(missing.status, 'fail');
  assert.match(missing.label, /Documents/);
  assert.match(missing.detail, /Full Disk Access/);
});

it('rejects UNC, devices and oversize components but permits long nested paths', () => {
  const where = {
    home: 'C:\\Users\\me',
    protectedPaths: [],
    deny: [],
    platform: /** @type {const} */ ('win32'),
  };
  for (const root of [
    '\\\\server\\share\\dir',
    '\\\\?\\D:\\dir',
    'D:\\CONOUT$',
    'D:\\aux .txt',
    'C:folder',
  ]) {
    assert.ok(rootProblem(root, where), root);
  }
  assert.throws(() => relativeSegments('a'.repeat(256), 'win32'));
  assert.equal(rootProblem(`D:\\${'folder\\'.repeat(48)}docs`, where), null);
});

it('enrolls with a code and previews the service without starting it', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  await using leader = await startTestDaemon({
    hostname: () => 'M'.repeat(100),
    modules: [createClusterModule()],
  });
  const self = await leader.services.nodes.get(leader.daemon.ctx.nodeId);
  assert.equal(self.name, 'M'.repeat(64));
  const { token } = await leader.services.tokens.create({
    label: 'laptop',
    role: 'node',
  });
  const env = { VESPIARY_HOME: dir.path, CODE: token };
  const result = await cli(
    ['init', '--join', leader.url, '--code', 'env:CODE'],
    { env }
  );
  assert.equal(result.code, 0, result.stderr);
  assert.ok(!result.stdout.includes(token));
  const config = await loadBootstrapConfig({
    env,
    hostname: () => `My-Mac-${'x'.repeat(87)}.local`,
  });
  assert.equal(config.cluster.mode, 'satellite');
  assert.equal(config.cluster.nodeName, 'My-Mac');
  assert.equal(config.cluster.transport, 'tunnel');
  if (['win32', 'darwin'].includes(process.platform)) {
    assert.deepEqual(config.cluster.capabilities, ['files']);
  }
  for (const option of ['--launchd', '--windows']) {
    const print = await cli(['install', 'service', option, '--print'], { env });
    assert.equal(print.code, 0, print.stderr);
    assert.match(
      print.stdout,
      option === '--launchd' ? /KeepAlive/ : /InteractiveToken/
    );
  }
});

it('reports service registration and recovery per platform', () => {
  assert.match(serviceCheck(true, false).detail, /--windows/);
  assert.match(serviceCheck(false, false).detail, /--launchd/);
  assert.equal(serviceCheck(true, true).detail, 'Registered');
  assert.equal(serviceCheck(false, true).detail, 'Loaded');
});
