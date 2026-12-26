import assert from 'node:assert/strict';
/** @import { Paths } from '../../core/types.d.ts' */
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createPaths, homeSelection } from '#core/paths.mjs';

import { homeCheck } from '../doctor/index.mjs';
import { cli } from './fixtures/cli.mjs';

const platform = process.platform === 'win32' ? 'win32' : 'darwin';

/**
 * An rc.3 home with an enrolled node and a home-relative store.
 * @param {string} dir - Temporary profile
 * @returns {Promise<{ env: { HOME: string; USERPROFILE: string; LOCALAPPDATA: string; }; paths: Paths; }>}
 */
const fixture = async dir => {
  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: join(dir, 'Local') };
  const paths = createPaths(join(dir, '.local', 'share', 'vespiary'));
  await mkdir(paths.run, { recursive: true });
  const token = join(paths.home, 'node-token');
  await writeFile(token, 'enrolled');
  await writeFile(
    paths.config,
    `cluster:\n  nodeToken: ${JSON.stringify(`file:${token}`)}\n`
  );
  await writeFile(paths.db, 'state');
  await writeFile(paths.masterKey, 'key');
  await writeFile(paths.nodeId, 'identity');
  return { env, paths };
};

it('keeps the rc.3 bootstrap and embeds its home in both login services', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  const config = await loadBootstrapConfig({ env });
  assert.equal(config.home, paths.home);
  assert.equal(config.store.url, paths.db);
  assert.deepEqual(config.masterKey, { file: paths.masterKey });
  assert.equal(config.cluster.nodeToken, 'enrolled');
  const agent = await cli(['install', 'service', '--launchd', '--print'], {
    env,
  });
  assert.ok(
    agent.stdout.includes(paths.home.replaceAll('&', '&amp;')),
    agent.stderr
  );
  const task = await cli(['install', 'service', '--windows', '--print'], {
    env,
  });
  const encoded = task.stdout.match(/-EncodedCommand ([^<]+)/)?.[1];
  assert.ok(encoded, task.stderr);
  assert.ok(
    Buffer.from(encoded, 'base64')
      .toString('utf16le')
      .includes(Buffer.from(paths.home).toString('base64'))
  );
});

it('explains how to move a legacy home even before the new directory exists', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  const selection = homeSelection(env, platform);
  const check = homeCheck(selection);
  assert.equal(check.status, 'warn');
  assert.ok(check.detail.includes(paths.home));
  assert.match(check.detail, /stop the service.*copy the whole home directory/);
  assert.match(check.detail, /VESPIARY_HOME.*--home.*restart/);
  assert.match(check.detail, /Keep the old directory.*vespiary doctor/);
  assert.equal(homeCheck(selection, paths.home, paths.home).status, 'ok');
});

it('warns about both directories when the platform default also exists', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  const selection = homeSelection(env, platform);
  await mkdir(selection.target, { recursive: true });
  await writeFile(createPaths(selection.target).config, '{}');
  const check = homeCheck(homeSelection(env, platform));
  assert.equal(check.status, 'warn');
  assert.ok(check.detail.includes(paths.home));
  assert.ok(check.detail.includes(selection.target));
});
