import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

/**
 * A server, by what it lets in without proof: `user@host`, the host being the
 * socket's folder or an address. `sameuser@host` lets everybody into the
 * database of their own name.
 */
const server = {
  trusted: /** @type {string[]} */ ([]),
  listens: true,
  major: 18,
};

/** Every login tried. */
const tried = /** @type {string[]} */ ([]);

/** The part of `pg` the check uses, answering as PostgreSQL 18 does. */
class FakeClient {
  /**
   * @param {{ connectionString: string }} options - The URL
   */
  constructor({ connectionString }) {
    const url = new URL(connectionString);
    this.user = String(url.searchParams.get('user'));
    this.host = String(url.searchParams.get('host'));
    this.database = url.pathname.slice(1);
  }

  on() {}

  /**
   * @returns {Promise<void>}
   */
  connect() {
    const login = `${this.user}@${this.host}`;
    tried.push(login);

    const own =
      this.database === this.user &&
      server.trusted.includes(`sameuser@${this.host}`);

    if (this.user === 'me' || server.trusted.includes(login) || own) {
      // Past the proof; only then is the role looked up.
      return this.user === 'vespiary_nobody'
        ? Promise.reject(
            Object.assign(new Error('role does not exist'), {
              routine: 'InitializeSessionUserId',
            })
          )
        : Promise.resolve();
    }

    return Promise.reject(
      Object.assign(new Error('Peer authentication failed'), {
        routine: 'auth_failed',
      })
    );
  }

  /**
   * @param {string} sql - The query
   * @returns {Promise<{ rows: Record<string, unknown>[] }>} The first row
   */
  query(sql) {
    const tells = server.major >= 16;

    if (!sql.includes('system_user')) {
      const row = { strong: false, listens: server.listens, used: false };

      return Promise.resolve({ rows: [{ ...row, tells }] });
    }

    if (!tells) {
      return Promise.reject(new Error('column "system_user" does not exist'));
    }

    // Nothing where no proof was asked.
    const trusted = server.trusted.includes(`${this.user}@${this.host}`);

    return Promise.resolve({
      rows: [{ proof: trusted ? null : `peer:${this.user}` }],
    });
  }

  end() {
    return Promise.resolve();
  }
}

mock.module('pg', { namedExports: { Client: FakeClient } });

const { checkLocalDatabase } = await import('../local-postgres.mjs');

const SOCKET = '/var/run/postgresql';
const URL_OF_ME = `postgres:///vespiary?host=${SOCKET}&user=me`;

/**
 * @param {string[]} trusted - The logins without proof
 * @param {{ listens?: boolean, major?: number }} [options] - Whether it has a
 * TCP port, and its version
 * @returns {Promise<string | null>} What the check says
 */
const problemWith = async (trusted, { listens = true, major = 18 } = {}) => {
  Object.assign(server, { trusted, listens, major });
  tried.length = 0;
  const { problem } = await checkLocalDatabase(URL_OF_ME);

  return problem;
};

describe('a PostgreSQL that lets programs in without proof', () => {
  it('is taken when every other login is asked for proof', async () => {
    const problem = await problemWith([]);
    assert.equal(problem, null);
  });

  it('is refused also where only its administrator is asked', async () => {
    for (const trusted of [
      [`vespiary_nobody@${SOCKET}`],
      ['vespiary_nobody@127.0.0.1'],
      [`postgres@${SOCKET}`],
      ['vespiary_nobody@::1'],
      [`sameuser@${SOCKET}`],
      ['sameuser@127.0.0.1'],
      ['sameuser@::1'],
    ]) {
      for (const major of [15, 18]) {
        const problem = await problemWith(trusted, { major });
        assert.match(String(problem), /log in as anybody/, String(trusted));
      }
    }
  });

  it('is refused where only the daemon itself is not asked', async () => {
    // `local sameuser all trust`, or a line for this very role: no other
    // login shows it.
    const problem = await problemWith([`me@${SOCKET}`], { major: 16 });
    assert.match(String(problem), /log in as anybody/);
  });

  it('asks no server before 16 how it was proven, which it cannot say', async () => {
    const problem = await problemWith([], { major: 15 });
    assert.equal(problem, null);
  });

  it('asks no port of a server that has none', async () => {
    // Somebody else's server may sit on that port.
    const problem = await problemWith(
      ['vespiary_nobody@127.0.0.1', 'vespiary_nobody@::1'],
      { listens: false }
    );
    assert.equal(problem, null);
    assert.ok(
      tried.every(login => login.endsWith(`@${SOCKET}`)),
      tried.join()
    );
  });
});
