import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { loadBootstrapConfig, writeBootstrapConfig } from '../bootstrap.mjs';
import { resolveValueRef } from '../value-ref.mjs';

const dir = await mkdtemp(join(tmpdir(), 'vespiary-bootstrap-'));
after(() => rm(dir, { recursive: true, force: true }));

describe('bootstrap config', () => {
  it('works without a config file', async () => {
    const home = join(dir, 'empty');
    const config = await loadBootstrapConfig({
      env: { VESPIARY_HOME: home },
      hostname: () => 'Studio.local',
    });
    assert.equal(config.home, home);
    assert.equal(config.configFileFound, false);
    assert.deepEqual(config.listen, {
      host: '127.0.0.1',
      port: 7700,
      trustProxy: false,
    });
    assert.equal(config.socket, join(home, 'run', 'vespiary.sock'));
    assert.deepEqual(config.store, {
      driver: 'sqlite',
      url: join(home, 'vespiary.db'),
      synchronous: 'FULL',
      cache: true,
    });
    assert.equal(config.cluster.mode, 'standalone');
    assert.equal(config.cluster.nodeName, 'Studio');
    assert.equal(config.cluster.nameFromHost, true);
    assert.deepEqual(config.masterKey, { file: join(home, 'master.key') });
    assert.deepEqual(config.seed, {
      settings: {},
      projects: [],
      people: [],
      accounts: [],
    });
  });

  it('reads config.yaml from the home and applies env overrides on top', async () => {
    const home = join(dir, 'yaml');
    await writeBootstrapConfig(join(home, 'config.yaml'), {
      listen: { host: '0.0.0.0', port: 8800 },
      logLevel: 'debug',
      cluster: { nodeName: 'box-1', labels: ['gpu'] },
      seed: { settings: { swarm: { maxConcurrentJobs: 2 } } },
    });
    const info = await stat(join(home, 'config.yaml'));
    assert.equal(info.mode & 0o777, 0o600);
    const config = await loadBootstrapConfig({
      env: {
        VESPIARY_HOME: home,
        VESPIARY_LISTEN_PORT: '9900',
        VESPIARY_NODE_LABELS: 'a, b',
        VESPIARY_GPU_CAPACITY: '2',
      },
    });
    assert.equal(config.configFileFound, true);
    assert.equal(config.listen.host, '0.0.0.0');
    assert.equal(config.listen.port, 9900);
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.cluster.nodeName, 'box-1');
    assert.equal(config.cluster.nameFromHost, false);
    assert.deepEqual(config.cluster.labels, ['a', 'b']);
    assert.equal(config.cluster.gpuCapacity, 2);
    assert.deepEqual(config.seed.settings, { swarm: { maxConcurrentJobs: 2 } });
  });

  it('infers postgres from the store url and resolves env: refs', async () => {
    const config = await loadBootstrapConfig({
      env: {
        VESPIARY_HOME: join(dir, 'pg'),
        VESPIARY_STORE_URL: 'env:DB_URL',
        DB_URL: 'postgres://u:p@db/vsp',
        VESPIARY_CLUSTER_MODE: 'member',
        VESPIARY_MASTER_KEY: 'x',
      },
    });
    assert.deepEqual(config.store, {
      driver: 'postgres',
      url: 'postgres://u:p@db/vsp',
      cache: true,
    });
    assert.equal(config.cluster.mode, 'member');
    assert.deepEqual(config.masterKey, { env: 'VESPIARY_MASTER_KEY' });
  });

  it('refuses a slip in the start of a store url, without quoting it', async () => {
    const slips = [
      'postgres:/u:hush@db/vsp',
      'postgres:u:hush@db/vsp',
      'postgres//u:hush@db/vsp',
      'postgres;//u:hush@db/vsp',
      'postgres:///u:hush@db/vsp',
      '//u:hush@db/vsp',
      'u:hush@db/vsp',
      'u:hu/sh@db/vsp',
      'postgres/u:hush@db/vsp',
      'host=db user=u password=hush dbname=vsp',
      'db/vsp?user=u&password=hush',
      'jdbc:postgresql://u:hush@db/vsp',
      'postgresql:://u:hush@db/vsp',
      '"postgres://u:hush@db/vsp"',
    ];
    /** Refused only where no driver says that it is postgres. */
    const socket = 'socket:/run/postgresql?db=vsp&password=hush';
    /** @type {Record<string, string>[]} */
    const envs = [
      'Postgres://u:hush@db/vsp',
      'postgress://u:hush@db/vsp',
      ' postgres://u:hush@db/vsp',
      ...slips,
      socket,
    ].map(url => ({ VESPIARY_STORE_URL: url }));
    // `init --store env:NAME` writes the driver too.
    for (const url of slips) {
      envs.push({ VESPIARY_STORE_URL: url, VESPIARY_STORE_DRIVER: 'postgres' });
    }

    for (const env of envs) {
      await assert.rejects(
        loadBootstrapConfig({ env: { VESPIARY_HOME: dir, ...env } }),
        error => {
          const { message } = /** @type {Error} */ (error);
          assert.match(message, /begins with postgres:/);
          assert.doesNotMatch(message, /hu/);
          return true;
        }
      );
    }
  });

  it('still takes every path and address that is meant', async () => {
    for (const [url, driver] of [
      ['/srv/a:b@c/vsp.db', 'sqlite'],
      ['/srv//a:b@c/vsp.db', 'sqlite'],
      ['./a:b@c.db', 'sqlite'],
      ['data/2026-12-31T10:00@home.db', 'sqlite'],
      ['me@home/postgres.db', 'sqlite'],
      ['postgres/vsp.db', 'sqlite'],
      ['postgres.db', 'sqlite'],
      ['C:\\Users\\a@b\\vsp.db', 'sqlite'],
      ['postgres://db/vsp?user=a:b@c', 'postgres'],
      ['postgres:///vsp?host=/run/postgresql&password=a:b@c', 'postgres'],
      ['/run/postgresql vsp', 'postgres'],
      ['Postgres://u:p@db/vsp', 'postgres'],
      [' postgres://u:p@db/vsp?password=x', 'postgres'],
      ['socket:/run/postgresql?db=vsp&password=x', 'postgres'],
    ]) {
      const { store } = await loadBootstrapConfig({
        env: {
          VESPIARY_HOME: dir,
          VESPIARY_STORE_URL: url,
          VESPIARY_STORE_DRIVER: driver,
        },
      });
      assert.equal(store.driver, driver, url);
    }
  });

  it("takes SQLite's synchronous level from the file and refuses unknown ones", async () => {
    const home = join(dir, 'synchronous');
    const configPath = join(home, 'config.yaml');

    await writeBootstrapConfig(configPath, {
      store: { synchronous: 'NORMAL' },
    });
    const config = await loadBootstrapConfig({ env: { VESPIARY_HOME: home } });
    assert.equal(config.store.synchronous, 'NORMAL');

    await writeFile(configPath, 'store:\n  synchronous: OFF\n');
    await assert.rejects(
      loadBootstrapConfig({ env: { VESPIARY_HOME: home } }),
      /synchronous/
    );
  });

  it('switches the read cache off by file or variable', async () => {
    const home = join(dir, 'cache');
    await writeBootstrapConfig(join(home, 'config.yaml'), {
      store: { cache: false },
    });
    const fromFile = await loadBootstrapConfig({
      env: { VESPIARY_HOME: home },
    });
    const fromEnv = await loadBootstrapConfig({
      env: { VESPIARY_HOME: dir, VESPIARY_STORE_CACHE: 'false' },
    });

    assert.deepEqual(
      [fromFile.store.cache, fromEnv.store.cache],
      [false, false]
    );
    await assert.rejects(
      loadBootstrapConfig({
        env: { VESPIARY_HOME: dir, VESPIARY_STORE_CACHE: 'off' },
      }),
      /VESPIARY_STORE_CACHE must be true or false/
    );
  });

  it('parses VESPIARY_LISTEN host:port including IPv6', async () => {
    const config = await loadBootstrapConfig({
      env: { VESPIARY_HOME: dir, VESPIARY_LISTEN: '[::1]:7000' },
    });
    assert.equal(config.listen.host, '::1');
    assert.equal(config.listen.port, 7000);
  });

  it('rejects inconsistent cluster settings and unknown keys', async () => {
    await assert.rejects(
      loadBootstrapConfig({
        env: { VESPIARY_HOME: dir, VESPIARY_CLUSTER_MODE: 'member' },
      }),
      /needs a shared postgres store/
    );
    await assert.rejects(
      loadBootstrapConfig({
        env: { VESPIARY_HOME: dir, VESPIARY_CLUSTER_MODE: 'satellite' },
      }),
      /primaryUrl and cluster.nodeToken/
    );
    const file = join(dir, 'typo.yaml');
    await writeFile(file, 'listn:\n  port: 1\n');
    await assert.rejects(
      loadBootstrapConfig({ env: { VESPIARY_HOME: dir }, configFile: file }),
      { code: 'E_INVALID' }
    );
    await writeFile(file, '- a list\n');
    await assert.rejects(
      loadBootstrapConfig({ env: { VESPIARY_HOME: dir }, configFile: file }),
      /must be a mapping/
    );
    await assert.rejects(
      loadBootstrapConfig({
        env: { VESPIARY_HOME: dir, VESPIARY_LISTEN_PORT: 'abc' },
      }),
      /non-negative integer/
    );
  });

  it('resolves env: and file: value refs', async () => {
    const file = join(dir, 'token.txt');
    await writeFile(file, 'from-file\n');
    const fromFile = await resolveValueRef(`file:${file}`);
    assert.equal(fromFile, 'from-file');
    const fromEnv = await resolveValueRef('env:X', { X: 'from-env' });
    assert.equal(fromEnv, 'from-env');
    const plain = await resolveValueRef('plain');
    assert.equal(plain, 'plain');
    await assert.rejects(resolveValueRef('env:MISSING', {}), {
      code: 'E_INVALID',
    });
    await assert.rejects(resolveValueRef(`file:${join(dir, 'missing')}`), {
      code: 'E_INVALID',
    });
  });

  it('refuses to write an invalid config', async () => {
    const file = join(dir, 'invalid.yaml');
    await assert.rejects(
      writeBootstrapConfig(
        file,
        /** @type {any} */ ({ listen: { port: 'x' } })
      ),
      {
        code: 'E_INVALID',
      }
    );
    await assert.rejects(readFile(file));
  });
});
