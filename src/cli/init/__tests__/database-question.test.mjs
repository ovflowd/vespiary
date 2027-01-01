import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

/** @import { CommandContext, InitInput } from '../../types.d.ts' */

/** What the machine answers, set by each test. */
const machine = {
  family: /** @type {'debian'|'arch'|null} */ ('debian'),
  checks: /** @type {{ problem: string | null, used: boolean }[]} */ ([]),
  lists: false,
};

mock.module('../../local-postgres.mjs', {
  namedExports: {
    linuxFamily: () => Promise.resolve(machine.family),
    localStoreUrl: () => 'postgres:///vespiary?host=/s&user=me',
    setupCommand: () =>
      Promise.resolve({
        command: 'sudo vespiary install postgres --user me',
        lists: machine.lists,
      }),
    checkLocalDatabase: () => Promise.resolve(machine.checks.shift()),
  },
});

const { promptMissing } = await import('../prompts.mjs');

const READY = { problem: null, used: false };

describe('the database a new installation is asked for', () => {
  /** @type {string} */
  let dir;
  let count = 0;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-db-q-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));
  beforeEach(() => {
    machine.family = 'debian';
    machine.checks = [];
    machine.lists = false;
  });

  /**
   * Runs the questions with everything but the database answered.
   *
   * @param {string[]} answers - What the selects are answered with
   * @param {Partial<InitInput>} [given] - What the flags gave
   * @param {Record<string, string>} [env] - The environment
   * @returns {Promise<{ store: InitInput['store'], asked: any[], notes: string[], home: string }>}
   * The store chosen, the questions and what was shown
   */
  const ask = async (answers, given = {}, env = {}) => {
    const home = given.home ?? join(dir, `h${count++}`);
    /** @type {any[]} */
    const asked = [];
    /** @type {string[]} */
    const notes = [];
    /**
     * Gives the next answer.
     *
     * @param {any} question - What was asked
     * @returns {Promise<string>} The answer
     */
    const answer = question => {
      asked.push(question);
      const next = answers.shift();
      assert.ok(next, `unexpected question: ${question.message}`);

      return Promise.resolve(next);
    };
    const prompt = {
      intro: () => {},
      warn: (/** @type {string} */ text) => notes.push(text),
      note: (/** @type {string} */ text, /** @type {string} */ title) =>
        notes.push(text, title),
      select: answer,
      text: answer,
      confirm: answer,
    };
    const input = /** @type {InitInput} */ ({
      cluster: 'standalone',
      listen: { host: '127.0.0.1', port: 7700 },
      publicUrl: '',
      orchestrator: { provider: 'claude', model: null },
      swarm: { provider: 'codex', model: null },
      maxJobs: 1,
      people: [{ name: 'Alice', roles: ['owner'] }],
      projects: [{ name: 'web' }],
      accounts: [{ provider: 'claude' }],
      channels: [{ id: 'x', platform: 'telegram', secrets: {}, group: null }],
      installAgents: [],
      service: 'none',
      ...given,
      home,
    });
    const ctx = /** @type {CommandContext} */ (
      /** @type {unknown} */ ({ prompt, io: { env, cwd: dir } })
    );
    await promptMissing(ctx, input);

    return { store: input.store, asked, notes, home };
  };

  it('is PostgreSQL first on Debian and Ubuntu', async () => {
    machine.checks = [READY];
    const { store, asked } = await ask(['postgres']);
    assert.equal(asked[0].initialValue, 'postgres');
    assert.deepEqual(store, {
      driver: 'postgres',
      url: 'postgres:///vespiary?host=/s&user=me',
    });
  });

  it('shows the command that needs root and waits for it', async () => {
    machine.checks = [
      { problem: 'role "me" does not exist', used: false },
      READY,
    ];
    const { store, notes } = await ask(['postgres', 'again']);
    assert.ok(notes.includes('sudo vespiary install postgres --user me'));
    assert.equal(store?.driver, 'postgres');
  });

  it('says who runs the steps of a command that only lists them', async () => {
    machine.checks = [{ problem: 'nothing answers', used: false }];
    machine.lists = true;
    const { notes } = await ask(['postgres', 'sqlite']);
    assert.match(notes.join(), /steps it lists as root/);
  });

  it('can still be SQLite when PostgreSQL is not ready', async () => {
    machine.checks = [{ problem: 'nothing answers', used: false }];
    const { store } = await ask(['postgres', 'sqlite']);
    assert.equal(store, undefined);
  });

  it('takes no database that holds another installation', async () => {
    machine.checks = [{ problem: null, used: true }];
    const { store, notes } = await ask(['postgres', 'sqlite']);
    assert.equal(store, undefined);
    assert.match(notes.join(), /already holds an installation/);
  });

  it('suggests SQLite where a new PostgreSQL needs work by hand, and elsewhere', async () => {
    machine.family = 'arch';
    const arch = await ask(['sqlite']);
    assert.equal(arch.asked[0].initialValue, 'sqlite');
    assert.match(arch.asked[0].options[0].hint, /pg_upgrade/);

    machine.family = null;
    const other = await ask(['sqlite']);
    assert.equal(other.asked[0].initialValue, 'sqlite');
    assert.deepEqual(
      other.asked[0].options.map((/** @type {any} */ o) => o.value),
      ['sqlite', 'url']
    );

    const given = await ask(['url', 'env:DB']);
    assert.deepEqual(given.store, { driver: 'postgres', url: 'env:DB' });
  });

  it('offers root no database of its own', async t => {
    const posix = /** @type {Required<NodeJS.Process>} */ (process);
    t.mock.method(posix, 'getuid', () => 0);
    const { asked } = await ask(['sqlite']);
    assert.deepEqual(
      asked[0].options.map((/** @type {any} */ o) => o.value),
      ['sqlite', 'url']
    );
  });

  it('is never asked of an installation that exists, a satellite or a choice made', async () => {
    const config = join(dir, 'configured');
    await mkdir(config);
    await writeFile(join(config, 'config.yaml'), '');
    const data = join(dir, 'with-data');
    await mkdir(data);
    await writeFile(join(data, 'vespiary.db'), '');

    for (const [given, env] of /** @type {const} */ ([
      [{ home: config, force: true }, {}],
      [{ home: data }, {}],
      [{ store: { driver: 'sqlite', url: null } }, {}],
      [{ file: /** @type {any} */ ({ bootstrap: { store: {} } }) }, {}],
      [{}, { VESPIARY_STORE_URL: 'env:X' }],
    ])) {
      const { asked } = await ask([], given, env);
      assert.deepEqual(asked, [], JSON.stringify(given));
    }
  });
});
