import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createPaths, homeSelection } from '#core/paths.mjs';

import { migrateHome } from '../commands/home.mjs';
import { homeCheck } from '../doctor/index.mjs';
import { cli } from './fixtures/cli.mjs';

const platform = process.platform === 'win32' ? 'win32' : 'darwin';

/**
 * An rc.3 home with an enrolled node and a home-relative store.
 * @param {string} dir - Temporary profile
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

it('refuses to migrate an explicitly selected CLI home', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  const result = await cli(['home', 'migrate', '--apply'], {
    env: { ...env, VESPIARY_HOME: paths.home },
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Unset VESPIARY_HOME/);
  assert.ok(existsSync(paths.db));
});

it('previews without writes and keeps a backup when switching the login service', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  /** @type {string[]} */
  const calls = [];
  const desktop = {
    platform: /** @type {NodeJS.Platform} */ (platform),
    /** Simulate a registered service. */
    installed: async () => true,
    /** @param {{home:string}} options - Service destination */
    install: async options => {
      calls.push(options.home);
      return 'service';
    },
  };
  const plan = await migrateHome(env, false, desktop);
  assert.equal(existsSync(plan.target), false);
  assert.equal(calls.length, 0);
  const result = await migrateHome(env, true, desktop);
  assert.deepEqual(calls, [plan.target]);
  assert.equal(existsSync(paths.home), false);
  assert.equal(homeSelection(env, platform).home, plan.target);
  for (const home of [result.backup, plan.target]) {
    const files = createPaths(home);
    const id = await readFile(files.nodeId, 'utf8');
    const key = await readFile(files.masterKey, 'utf8');
    const db = await readFile(files.db, 'utf8');
    assert.deepEqual([id, key, db], ['identity', 'key', 'state']);
  }
  const config = await loadBootstrapConfig({ env, home: plan.target });
  assert.equal(config.cluster.nodeToken, 'enrolled');
});

it('rolls back failed registration and refuses live or competing homes', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const { env, paths } = await fixture(dir.path);
  const selection = homeSelection(env, platform);
  await assert.rejects(
    migrateHome(env, true, {
      platform,
      installed: async () => true,
      install: async () => {
        throw new Error('registration failed');
      },
    }),
    /registration failed/
  );
  assert.ok(existsSync(paths.db));
  assert.equal(existsSync(selection.target), false);
  await writeFile(paths.pidfile, String(process.pid));
  await assert.rejects(migrateHome(env, true, { platform }), /running/);
  await unlink(paths.pidfile);
  await mkdir(selection.target, { recursive: true });
  await writeFile(createPaths(selection.target).config, '{}');
  await assert.rejects(migrateHome(env, true, { platform }), /already exists/);
  const check = homeCheck(homeSelection(env, platform));
  assert.equal(check.status, 'warn');
  assert.ok(check.detail.includes(paths.home));
  assert.ok(check.detail.includes(selection.target));
});
