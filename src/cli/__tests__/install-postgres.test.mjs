import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';

import {
  assertLogin,
  assertUsable,
  databaseSteps,
  inspectServer,
  readDatabase,
  serverSteps,
} from '../postgres-setup.mjs';
import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { ServerState, SetupStep } from '../postgres-types.d.ts' */

/**
 * @param {Partial<ServerState>} [state] - What differs from nothing installed
 * @returns {ServerState} The server
 */
const server = state => ({
  family: 'debian',
  installed: false,
  initialized: false,
  answering: false,
  ...state,
});

/**
 * @param {SetupStep[]} steps - The steps
 * @returns {string} One line per step
 */
const text = steps => steps.map(({ argv }) => argv.join(' ')).join('\n');

/** Words that change a server's settings or stop it. */
const SERVER_CHANGE = /ALTER SYSTEM|restart|initdb|pg_hba|apt-get|pacman/;

describe('vespiary install postgres', () => {
  it('installs a server only where there is none, then takes its port away', () => {
    const debian = text(serverSteps(server()));
    assert.match(
      debian,
      /^apt-get update\napt-get install -y --no-remove postgresql\n/
    );
    assert.match(debian, /ALTER SYSTEM SET listen_addresses = ''\nsystemctl/);
    assert.doesNotMatch(debian, /initdb|pacman/);

    const arch = text(serverSteps(server({ family: 'arch' })));
    assert.match(arch, /^pacman -S --needed --noconfirm postgresql\n/);
    assert.match(arch, /initdb .*--auth-local=peer --auth-host=scram-sha-256/);
    assert.match(arch, /listen_addresses = ''/);

    // Installed, never set up: nothing there is anybody's yet.
    const empty = server({ family: 'arch', installed: true });
    const made = text(serverSteps(empty));
    assert.match(made, /^runuser -u postgres -- initdb /);
    assert.doesNotMatch(made, /pacman/);
  });

  it('never touches the settings of a server that was there', () => {
    for (const family of /** @type {const} */ (['debian', 'arch'])) {
      const there = { family, installed: true, initialized: true };
      assert.deepEqual(serverSteps(server({ ...there, answering: true })), []);
      assert.throws(() => serverSteps(server(there)), /not Vespiary/);
    }

    assert.doesNotMatch(text(databaseSteps('alice')), SERVER_CHANGE);
  });

  it('takes a server, or what is left of one, for somebody else’s', async t => {
    const temp = await tempDir('vsp-pg-at-');
    t.after(temp.cleanup);
    // The server's administrator gets no answer, or the answer of a test.
    const bin = join(temp.dir, 'bin');
    const answer = join(temp.dir, 'answer');
    await mkdir(bin);
    await writeFile(
      join(bin, 'runuser'),
      `#!/bin/sh\n[ -e '${answer}' ] && echo 1\n`
    );
    await chmod(join(bin, 'runuser'), 0o755);
    const env = { PATH: `${bin}:${SYSTEM_PATH}` };
    let count = 0;

    /**
     * What a machine with these files is taken for.
     *
     * @param {'debian'|'arch'} family - The distribution
     * @param {readonly string[]} files - What is on it
     * @returns {Promise<ServerState>} The server
     */
    const machine = async (family, files) => {
      const at = join(temp.dir, `m${count++}`);

      for (const file of files) {
        await mkdir(dirname(join(at, file)), { recursive: true });
        await writeFile(join(at, file), '');
      }

      return await inspectServer(family, { root: true, env, at });
    };

    for (const [family, files] of /** @type {const} */ ([
      // "apt remove" keeps the settings and the data.
      ['debian', ['etc/postgresql/17/main/postgresql.conf']],
      ['debian', ['var/lib/postgresql/16/main/PG_VERSION']],
      ['arch', ['var/lib/postgres/data/PG_VERSION']],
      // Arch's server with its data somewhere else.
      ['arch', ['etc/systemd/system/postgresql.service.d/data.conf']],
      [
        'arch',
        ['etc/systemd/system/multi-user.target.wants/postgresql.service'],
      ],
    ])) {
      const found = await machine(family, files);
      assert.equal(found.initialized, true, String(files));
      assert.throws(() => serverSteps(found), /not Vespiary/, String(files));
    }

    for (const [family, files] of /** @type {const} */ ([
      ['debian', ['var/lib/postgresql/.psql_history']],
      ['arch', ['usr/bin/postgres']],
    ])) {
      const found = await machine(family, files);
      assert.equal(found.initialized, false, String(files));
    }

    await writeFile(answer, '');

    for (const family of /** @type {const} */ (['debian', 'arch'])) {
      const running = await machine(family, []);
      assert.deepEqual(serverSteps(running), [], family);
    }
  });

  it('never waits at a password prompt', () => {
    for (const { argv } of databaseSteps('alice')) {
      assert.ok(argv.includes('-w'), argv.join(' '));
    }
  });

  it('makes a role that owns its database and nothing else', () => {
    const made = text(databaseSteps('alice'));
    assert.match(
      made,
      /CREATE ROLE "alice" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION/
    );
    assert.match(made, /CREATE DATABASE vespiary OWNER "alice"/);
    assert.match(made, /REVOKE ALL ON DATABASE vespiary FROM PUBLIC/);
    assert.match(made, /-d vespiary -Atc REVOKE ALL ON SCHEMA public FROM/);
    assert.doesNotMatch(made, /PASSWORD/);

    const again = text(
      databaseSteps('alice', { role: 'weak', owner: 'alice' })
    );
    assert.doesNotMatch(again, /CREATE/);
    assert.match(again, /REVOKE/);
  });

  it('reads what is there, and refuses what it must not use', async () => {
    const answers = ['140012', '0', 'weak', ''];
    const found = await readDatabase('alice', () =>
      Promise.resolve(String(answers.shift()))
    );
    assert.deepEqual(found, {
      version: 14,
      trusted: false,
      role: 'weak',
      owner: null,
    });
    assert.doesNotThrow(() => assertUsable(found, 'alice'));

    for (const [state, reason] of /** @type {const} */ ([
      [{ version: 13 }, /needs 14 or later/],
      [{ trusted: true }, /"trust" lines.*does not edit/],
      [{ role: 'strong' }, /does not change it/],
      [{ owner: 'bob' }, /belongs to bob/],
    ])) {
      assert.throws(
        () => assertUsable({ ...found, ...state }, 'alice'),
        reason
      );
    }
  });

  it('says when the server does not take the system user', async () => {
    await assert.rejects(
      assertLogin('alice', argv => {
        assert.ok(argv.includes('-w'), 'a prompt would hang the installer');

        return Promise.reject(new Error('password needed'));
      }),
      /does not let alice in.*does not edit.*password needed/
    );
  });

  describe('the command', { skip: process.getuid?.() === 0 }, () => {
    /** @type {{ dir: string, cleanup: () => Promise<void> }} */
    let temp;

    before(async () => {
      temp = await tempDir('vsp-pg-');
    });
    after(async () => {
      await temp.cleanup();
    });

    it('runs nothing without root', async () => {
      const result = await cli(['install', 'postgres'], {
        env: { HOME: temp.dir },
        cwd: temp.dir,
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /needs root|on Debian, Ubuntu and Arch only/);
    });

    it('gives no role to root, postgres or the user of jobs', async t => {
      for (const user of ['root', 'postgres', 'vespiary-agent', 'a"; DROP']) {
        const result = await cli(
          ['install', 'postgres', '--print', '--user', user],
          { env: { HOME: temp.dir }, cwd: temp.dir }
        );

        if (result.stderr.includes('Arch only')) {
          t.skip('no distribution Vespiary sets PostgreSQL up on');

          return;
        }

        assert.equal(result.code, 1, user);
        assert.match(result.stderr, /cannot have Vespiary's database/, user);
      }
    });

    it('prints the steps for a user that exists', async t => {
      const result = await cli(
        ['install', 'postgres', '--print', '--user', userInfo().username],
        { env: { HOME: temp.dir, PATH: SYSTEM_PATH }, cwd: temp.dir }
      );

      if (/Arch only|does not answer|cannot have/.test(result.stderr)) {
        t.skip('this machine cannot show them');

        return;
      }

      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stdout,
        /REVOKE ALL ON DATABASE vespiary FROM PUBLIC/
      );
    });
  });
});
