import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseEnv, promisify } from 'node:util';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { readText, readYaml } from '#test/repo.mjs';

/** @import { TestContext } from 'node:test' */

const FILES = '../helm/vespiary/files';
const SCRIPT = await readText('deploy/helm/vespiary/files/postgres.sh');
const ROLE = await readText('deploy/helm/vespiary/files/postgres-role.sql');

describe('the PostgreSQL the deployments bring', () => {
  it('is what a new Compose installation takes, with no password in .env', async () => {
    const example = await readText('deploy/compose/.env.example');
    const env = parseEnv(example);
    assert.equal(env.COMPOSE_PROFILES, 'postgres');
    assert.equal(env.VESPIARY_STORE_URL, 'file:/run/vespiary-db/url');
    assert.equal(env.POSTGRES_PASSWORD, undefined);
    assert.doesNotMatch(example, /change-me/);
  });

  it('starts the same way in every deployment, from the pinned image', async () => {
    const values = await readYaml('deploy/helm/vespiary/values.yaml');

    for (const name of ['compose.yaml', 'compose.cluster.yaml']) {
      const file = await readYaml(`deploy/compose/${name}`);
      const { postgres } = file.services;
      assert.match(postgres.image, /@sha256:[0-9a-f]{64}$/, name);
      // Dependabot bumps Compose only: the chart follows.
      assert.equal(values.postgresql.image, postgres.image, name);
      assert.equal(file.configs['database-start'].file, `${FILES}/postgres.sh`);
      assert.equal(
        file.configs['database-role'].file,
        `${FILES}/postgres-role.sql`
      );
      assert.deepEqual(
        postgres.environment,
        { POSTGRES_PASSWORD: '${POSTGRES_PASSWORD:-}' },
        `${name}: no superuser of the daemon's name`
      );
    }
  });

  it('gives the daemon a role that owns one database, over a login with proof', () => {
    assert.match(
      ROLE,
      /CREATE ROLE vespiary LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'password'/
    );
    assert.match(ROLE, /REVOKE ALL ON DATABASE vespiary FROM PUBLIC/);
    assert.match(ROLE, /REVOKE ALL ON SCHEMA public FROM PUBLIC/);
    assert.match(ROLE, /log_min_error_statement = 'panic'/);
    // The image would trust every program that shares its network.
    assert.match(SCRIPT, /--auth-local=peer --auth-host=scram-sha-256/);
    assert.match(SCRIPT, /"change-me"/);
    assert.match(SCRIPT, /head -c 32 \/dev\/urandom/);
  });

  it('keeps its line ends on a Windows checkout', async () => {
    const attributes = await readText('.gitattributes');
    assert.match(
      attributes,
      /^\/deploy\/helm\/vespiary\/files\/\* text eol=lf$/m
    );
  });

  it('renders for an upgrade that reuses values from before it', async () => {
    for (const name of ['_helpers.tpl', 'statefulset.yaml', 'database.yaml']) {
      const template = await readText(`deploy/helm/vespiary/templates/${name}`);
      assert.match(template, /\(\.Values\.postgresql\)\.enabled/, name);
      assert.doesNotMatch(template, /if (and )?\.Values\.postgresql\./, name);
    }
  });

  it('keeps the chart off unless it is asked for', async () => {
    const values = await readYaml('deploy/helm/vespiary/values.yaml');
    assert.equal(values.postgresql.enabled, false);
    const statefulset = await readText(
      'deploy/helm/vespiary/templates/statefulset.yaml'
    );
    assert.match(statefulset, /listen_addresses=127\.0\.0\.1/);
  });
});

/**
 * The script with the image's folders in a temporary one, and a stand-in for
 * the image's entrypoint.
 *
 * @param {TestContext} t - The test
 * @returns {Promise<{ dir: string, start: (env?: Record<string, string>) => Promise<{ code: number, stderr: string }>, read: (file: string) => Promise<string>, setUp: () => Promise<void> }>}
 * The folder, a start, a file in it and what the image does to a new one
 */
const database = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vsp-db-sh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'bin'));
  await mkdir(join(dir, 'share'));
  await writeFile(join(dir, 'bin', 'docker-entrypoint.sh'), '#!/bin/sh\n');
  await chmod(join(dir, 'bin', 'docker-entrypoint.sh'), 0o755);
  await writeFile(
    join(dir, 'postgres.sh'),
    SCRIPT.replaceAll('/var/lib/postgresql/vespiary', join(dir, 'kept'))
      .replaceAll('/var/lib/postgresql/', `${dir}/`)
      .replaceAll('/run/vespiary-db', join(dir, 'share'))
  );

  return {
    dir,
    start: async (env = {}) => {
      try {
        const { stderr } = await promisify(execFile)(
          'bash',
          [join(dir, 'postgres.sh'), 'postgres'],
          {
            env: {
              PATH: `${join(dir, 'bin')}:${SYSTEM_PATH}`,
              PGDATA: join(dir, '18', 'docker'),
              VESPIARY_GID: String(process.getgid?.()),
              ...env,
            },
          }
        );

        return { code: 0, stderr };
      } catch (error) {
        const { code, stderr } = /** @type {any} */ (error);

        return { code, stderr };
      }
    },
    read: file => readFile(join(dir, file), 'utf8'),
    setUp: async () => {
      await mkdir(join(dir, '18', 'docker'), { recursive: true });
      await writeFile(join(dir, '18', 'docker', 'PG_VERSION'), '18\n');
    },
  };
};

/** What postgres-role.sql does last, at the path the script has here. */
const finish = async (/** @type {string} */ dir) => {
  const last = ROLE.trim().split('\n').at(-1) ?? '';
  assert.equal(last, '\\! rm -f /var/lib/postgresql/vespiary/setting-up');
  await rm(join(dir, 'kept', 'setting-up'));
};

describe(
  'the start script of the database',
  { skip: process.platform !== 'linux' || process.getuid?.() === 0 },
  () => {
    it('starts again after a whole first start, and says so after a cut one', async t => {
      const { dir, start, setUp } = await database(t);

      const first = await start();
      assert.equal(first.code, 0, first.stderr);
      // initdb did not get to make the data folder: tried again.
      const retried = await start();
      assert.equal(retried.code, 0, retried.stderr);

      await setUp();
      const cut = await start();
      assert.equal(cut.code, 1);
      assert.match(cut.stderr, /cut off before it was ready.*volume/);

      await finish(dir);
      const whole = await start();
      assert.equal(whole.code, 0, whole.stderr);
    });

    it('starts again with its data after a try with another major', async t => {
      const { dir, start, setUp } = await database(t);

      await start();
      await setUp();
      await finish(dir);
      // An image of another major looks for its own folder, and stops.
      const other = await start({ PGDATA: join(dir, '19', 'docker') });
      assert.equal(other.code, 0, other.stderr);
      const back = await start();
      assert.equal(back.code, 0, back.stderr);
    });

    it('gives the role and the URL one password', async t => {
      const { start, read } = await database(t);

      await start();
      const made = await read('kept/password');
      assert.match(made, /^[0-9a-f]{64}$/);
      await start({ POSTGRES_PASSWORD: 'mine' });
      const given = await read('kept/password');
      assert.equal(given, 'mine');
      const url = await read('share/url');
      assert.equal(
        url,
        'postgres://vespiary:%6d%69%6e%65@postgres:5432/vespiary?sslmode=disable'
      );
    });

    it('says when it knows no password, and leaves an old database as it is', async t => {
      const { start, setUp, read } = await database(t);

      // A database from before this script: no files of its own.
      await setUp();
      const unknown = await start();
      assert.equal(unknown.code, 0, unknown.stderr);
      assert.match(unknown.stderr, /no password of this database/);

      const known = await start({ POSTGRES_PASSWORD: 'theirs' });
      assert.equal(known.stderr, '');
      const url = await read('share/url');
      assert.match(url, /^postgres:\/\/vespiary:%74/);
      await assert.rejects(read('kept/password'), { code: 'ENOENT' });
    });
  }
);
