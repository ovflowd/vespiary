import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  access,
  chmod,
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { processExists } from '#core/proc.mjs';
import { runCommand } from '#core/process.mjs';
import { createSecrets, parseMasterKey } from '#core/secrets.mjs';
import { VERSION } from '#core/version.mjs';
import { namespace as usageLeases } from '#services/usage-lease.mjs';
import { createSettleTurn } from '#src/daemon-timers.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { openStore } from '#store/index.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { AccountsService } from '#services/types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Readable } from 'node:stream' */

const run = promisify(execFile);
const BIN = join(import.meta.dirname, '..', '..', 'bin', 'vespiary.mjs');

/**
 * Starts a daemon once and reads its open alerts.
 *
 * @param {{ path: string, socket: string }} home - Home of the node
 * @param {string} version - What its Git reports
 * @param {Partial<BootstrapConfig['cluster']>} [cluster] -
 * Kind of node
 * @returns {Promise<string[]>} Their texts
 */
const alertsWithGit = async (home, version, cluster) => {
  const bin = join(home.path, 'bin');
  await mkdir(bin, { recursive: true });
  const script = `#!/bin/sh\necho "git version ${version}"\n`;
  await writeFile(join(bin, 'git'), script, { mode: 0o755 });
  const env = {
    PATH: bin,
    VESPIARY_HOME: home.path,
    VESPIARY_LISTEN_PORT: '0',
    VESPIARY_SOCKET: home.socket,
  };
  const config = await loadBootstrapConfig({ env });
  const daemon = await startDaemon({
    env,
    config: { ...config, cluster: { ...config.cluster, ...cluster } },
    log: createLogger({ level: 'silent' }),
    modules: [],
    handleSignals: false,
  });
  try {
    const { eventsLog } = daemon.ctx.services;
    await eventsLog.sweepAlerts();
    const open = await eventsLog.recent({ alerts: 'open' });
    return open.map(alert => String(alert.data.text));
  } finally {
    await daemon.stop();
  }
};

/**
 * @param {Awaited<ReturnType<typeof startDaemon>>} daemon - The daemon
 * @returns {Promise<string[]>} The states of the tasks it lists
 */
const listedStates = async ({ ctx }) => {
  const page = await ctx.services.tasks.list({ scope: null });

  return page.tasks.map(task => task.state);
};

describe('daemon', () => {
  it('keeps the registered name when upgrading a node with a domain', async () => {
    await using home = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const options = {
      env,
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    };
    const old = await startDaemon({
      ...options,
      env: { ...env, VESPIARY_NODE_NAME: 'Studio.local' },
    });
    await old.stop();

    const config = await loadBootstrapConfig({
      env,
      hostname: () => 'Studio.local',
    });
    assert.equal(config.cluster.nodeName, 'Studio');
    const upgraded = await startDaemon({ ...options, config });
    try {
      const { ctx } = upgraded;
      const stored = await ctx.services.nodes.get(ctx.nodeId);
      assert.equal(stored.name, 'Studio.local');
      assert.equal(ctx.config.cluster.nodeName, stored.name);
    } finally {
      await upgraded.stop();
    }
  });

  it('takes write access to its programs from others before it runs one or listens', async t => {
    if (process.platform === 'win32') {
      t.skip('file modes');
      return;
    }
    await using home = await tempDaemonHome();
    const bin = join(home.path, '.local/bin');
    await mkdir(bin, { recursive: true });
    const seen = join(home.path, 'seen');
    const git = join(bin, 'git');
    const script = `#!/bin/sh\n/bin/ls -l "$0" >> ${seen}\necho "git version 2.55.0"\n`;
    await writeFile(git, script);
    await chmod(git, 0o775);
    await symlink('../../jobs/one/codex', join(bin, 'codex'));
    const env = {
      HOME: home.path,
      PATH: bin,
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
      VESPIARY_AGENT_USER: 'agent',
    };
    /** @type {string[]} */
    const lines = [];
    const daemon = await startDaemon({
      env,
      log: createLogger({
        destination: { write: line => lines.push(JSON.parse(line).msg) },
      }),
      modules: [],
      handleSignals: false,
    });
    try {
      const runs = await readFile(seen, 'utf8');
      assert.match(runs, /^-rwxr-xr-x/);
      assert.doesNotMatch(runs, /^-rwxrwxr-x/m);
      const closed = lines.findIndex(line => line.startsWith('took write'));
      assert.ok(
        closed !== -1 && closed < lines.indexOf('listening'),
        lines.join('\n')
      );
      const { eventsLog } = daemon.ctx.services;
      await eventsLog.sweepAlerts();
      const open = await eventsLog.recent({ alerts: 'open' });
      const texts = open.map(alert => String(alert.data.text));
      assert.ok(
        texts.some(text => text.includes(join(bin, 'codex'))),
        texts.join('\n')
      );
    } finally {
      await daemon.stop();
    }
  });

  it('alerts on a broken deployed status line before starting modules', async () => {
    await using home = await tempDaemonHome();
    const dir = join(home.path, 'orchestrator', '.vespiary');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'orchestrator-claude-settings.json'),
      JSON.stringify({
        statusLine: { command: '/missing-node /retired/cli status-line' },
      })
    );
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const daemon = await startDaemon({
      env,
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    });
    try {
      const events = await daemon.ctx.services.eventsLog.list({
        types: ['alert'],
      });
      assert.match(JSON.stringify(events), /missing-node/);
      assert.equal(events[0].subjectId, daemon.ctx.nodeId);
    } finally {
      await daemon.stop();
    }
  });

  it(
    'serves a canonical daemon home through a short socket on long scratch paths',
    {
      skip: process.platform === 'win32',
    },
    async t => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
      const target = join(dir.path, 'x'.repeat(110));
      const alias = join(dir.path, 't');
      await mkdir(target);
      await symlink(target, alias);
      for (const [mode, root] of [
        ['alias', alias],
        ['canonical', target],
      ]) {
        await t.test(
          mode,
          { skip: mode === 'canonical' && process.platform !== 'linux' },
          async () => {
            const previous = process.env.TMPDIR;
            process.env.TMPDIR = root;
            try {
              await using d = await startTestDaemon();
              const parent = await realpath(target);
              assert.equal(dirname(d.home), parent);
              assert.ok(Buffer.byteLength(d.socket) <= 103);
              const config = await loadBootstrapConfig({
                env: { VESPIARY_HOME: d.home },
              });
              assert.equal(config.socket, d.socket);
              const { stdout } = await run(
                process.execPath,
                [BIN, 'status', '--json'],
                {
                  env: { PATH: process.env.PATH, VESPIARY_HOME: d.home },
                  timeout: 5000,
                }
              );
              assert.equal(JSON.parse(stdout).node.version, VERSION);
            } finally {
              if (previous === undefined) {
                delete process.env.TMPDIR;
              } else {
                process.env.TMPDIR = previous;
              }
            }
          }
        );
      }
    }
  );

  it(
    'ends all that a command of it started at the time limit',
    { skip: process.platform === 'win32' && 'no process groups on Windows' },
    async t => {
      await using daemon = await startTestDaemon({ modules: [] });
      assert.ok(daemon.url);
      const script = 'sleep 60 & echo $!; wait';
      const result = await runCommand('/bin/sh', ['-c', script], {
        timeoutMs: 500,
      });
      assert.equal(result.errorCode, 'ETIMEDOUT');
      const pid = Number(result.stdout);
      assert.ok(pid > 0);
      t.after(() => {
        if (processExists(pid)) {
          process.kill(pid, 'SIGKILL');
        }
      });
      await waitUntil(() => !processExists(pid), {
        what: 'the process of the command to end',
        timeoutMs: 2000,
      });
    }
  );

  it('writes a pidfile, keeps the socket and master key private and cleans up on stop', async () => {
    await using test = await startTestDaemon();
    const pidFile = join(test.home, 'run', 'vespiary.pid');
    const pid = await readFile(pidFile, 'utf8');
    assert.equal(pid.trim(), String(process.pid));
    const socket = await stat(test.socket);
    assert.equal(socket.mode & 0o777, 0o600);
    const key = await stat(join(test.home, 'master.key'));
    assert.equal(key.mode & 0o777, 0o600);
    const nodes = await test.services.nodes.list();
    assert.equal(nodes[0]?.version, VERSION);

    await test.daemon.stop();

    await assert.rejects(access(test.socket), { code: 'ENOENT' });
    await assert.rejects(access(pidFile), { code: 'ENOENT' });
  });

  it('starts with another master key, deletes nothing and alerts until the original is back', async () => {
    await using home = await tempDaemonHome();
    const options = {
      env: {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
      },
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    };
    const file = join(home.path, 'master.key');

    /**
     * Starts the daemon once and reads what it says about its key.
     *
     * @param {(services: Services) => Promise<unknown>} [use] -
     * What to do before it stops
     * @returns {Promise<VespiaryEvent[]>}
     */
    const start = async use => {
      const daemon = await startDaemon(options);
      const { services } = daemon.ctx;
      try {
        await use?.(services);
        await services.eventsLog.sweepAlerts();
        return await services.eventsLog.recent({ alerts: 'open' });
      } finally {
        await daemon.stop();
      }
    };

    /** @type {string[]} */
    const ids = [];
    const before = await start(async ({ secrets }) => {
      for (const kind of ['first', 'second']) {
        const { id } = await secrets.create({ kind, value: 'stored' });
        ids.push(id);
      }
    });
    assert.deepEqual(before, []);
    const original = await readFile(file);
    await rm(file);
    const text = `This master key does not open every stored secret. Put the original key back at ${file} and restart. If it is lost or already there, enter the credentials that stopped working again.`;
    const lost = await start(({ secrets }) => secrets.update(ids[0], 'again'));
    const partly = await start(({ secrets }) => secrets.remove(ids[0]));
    const theirs = createSecrets(parseMasterKey(original)).keyId;
    for (const open of [lost, partly]) {
      const [master, chat, ...rest] = open.map(alert => alert.data);
      assert.deepEqual(rest, []);
      assert.equal(master?.text, text);
      assert.equal(chat?.kind, 'chat_key');
      assert.match(
        String(chat?.text),
        new RegExp(`not the one for private chats \\(theirs: ${theirs},`)
      );
    }
    await writeFile(file, original);
    const after = await start(async services => {
      const left = await services.secrets.list();
      assert.deepEqual(
        left.map(({ kind }) => kind),
        ['second']
      );
    });
    assert.deepEqual(after, []);
  });

  it('alerts on an old Git until a start finds a newer one, but not on a node that only shares files', async () => {
    await using home = await tempDaemonHome();
    await using share = await tempDaemonHome();
    const old = await alertsWithGit(home, '2.42.0');
    assert.deepEqual(old, [
      'Git 2.42.0 is too old here, Vespiary needs 2.43 or newer. The merge queue cannot land work with it. Update Git, then restart Vespiary on this node.',
    ]);
    const updated = await alertsWithGit(home, '2.43.0');
    assert.deepEqual(updated, []);
    const files = await alertsWithGit(share, '2.42.0', {
      mode: 'satellite',
      capabilities: ['files'],
    });
    assert.deepEqual(files, []);
  });

  it('drops the usage receipts of leases that ended over a month ago', async () => {
    await using test = await startTestDaemon({
      intervals: { housekeepingMs: 20 },
    });
    const { kv } = test.services;
    await kv.set(usageLeases, 'recent', { cancelled: true });
    await kv.set(usageLeases, 'old', { cancelled: true });
    const { url } = test.daemon.config.store;
    const store = openStore({ driver: 'sqlite', url });
    await store.run('UPDATE kv SET updated_at = ? WHERE key = ?', [
      Date.now() - 31 * DAY_MS,
      'old',
    ]);
    await store.close();
    await waitUntil(
      async () => {
        const kept = await kv.keys(usageLeases);
        return kept.join() === 'recent';
      },
      { what: 'the hourly sweep' }
    );
  });

  it('seals the private chats of before, on a timer', async t => {
    // The first pass comes once the row below is in: a store of its own takes
    // the start of a thread before it can write it.
    await using test = await startTestDaemon({
      intervals: { sealChatsMs: 2000 },
    });
    const { url } = test.daemon.config.store;
    const store = openStore({ driver: 'sqlite', url });
    t.after(() => store.close());
    await store.run(
      `INSERT INTO requests (id, title, text, source, chat_kind, from_label, status, created_at, updated_at)
       VALUES ('r_old', 'Private chat', 'of before', 'chat', 'dm', 'Ana', 'closed', 1, 1)`
    );
    await waitUntil(
      async () => {
        const row = await store.get(
          "SELECT text_sealed FROM requests WHERE id = 'r_old'"
        );
        return row?.text_sealed !== null;
      },
      { what: 'the sealing pass' }
    );
    const request = await test.services.requests.get('r_old');
    assert.equal(request.text, 'of before');
  });

  it('applies the seed and mounts module routes under /api/v1 and at the root', async () => {
    await using test = await startTestDaemon({
      seed: {
        settings: { instance: { name: 'seeded' } },
        projects: [
          { name: 'seeded-project', sourceKind: 'path', source: '/srv/s' },
        ],
        people: [],
        accounts: [],
      },
      modules: [
        {
          name: 'probe',
          async routes(app) {
            app.get('/probe', async () => ({ ok: 'api' }));
          },
          async rootRoutes(app) {
            app.get('/probe-root', async () => ({ ok: 'root' }));
          },
        },
      ],
    });
    const instance = await test.services.settings.get('instance');
    assert.equal(instance.name, 'seeded');
    const project = await test.services.projects.get('seeded-project');
    assert.equal(project.sourceKind, 'path');
    const api = await test.adminFetch('/api/v1/probe');
    const apiBody = await api.json();
    assert.deepEqual(apiBody, { ok: 'api' });
    const root = await test.adminFetch('/probe-root');
    const rootBody = await root.json();
    assert.deepEqual(rootBody, { ok: 'root' });
  });

  it('brings the saved state of tasks up to date, also while another node leads', async () => {
    await using home = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const options = {
      env,
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    };
    /**
     * Makes a task look queued although its job is gone.
     *
     * @param {Awaited<ReturnType<typeof startDaemon>>} daemon - The daemon
     */
    const fallBehind = async ({ ctx }) => {
      await ctx.services.tasks.add(
        { project: 'p', title: 't' },
        { by: 'cli', personId: null, steer: true }
      );
      const store = openStore({
        driver: 'sqlite',
        url: join(home.path, 'vespiary.db'),
      });
      await store.run(
        "UPDATE tasks SET job_id = 'j_gone', state = 'queued' WHERE state = 'todo'"
      );
      await store.close();
    };
    const first = await startDaemon(options);
    try {
      await first.ctx.services.projects.create({
        name: 'p',
        sourceKind: 'path',
        source: '/srv/p',
      });
      await fallBehind(first);
    } finally {
      await first.stop();
    }

    // As an older member that saves no states.
    const store = openStore({
      driver: 'sqlite',
      url: join(home.path, 'vespiary.db'),
    });
    await store.run(
      "UPDATE leases SET holder = 'n_older', expires_at = ? WHERE name = 'leader'",
      [Date.now() + DAY_MS]
    );
    await store.close();

    const second = await startDaemon({
      ...options,
      intervals: { settleTasksMs: 20, settleAllTasksMs: 20 },
    });
    try {
      assert.equal(second.ctx.isLeader(), false);
      const atStart = await listedStates(second);
      await fallBehind(second);
      await waitUntil(async () => {
        const states = await listedStates(second);

        return states.every(state => state === 'needs-you');
      });

      assert.deepEqual(atStart, ['needs-you']);
    } finally {
      await second.stop();
    }
  });

  it('goes on with a started goal after a restart', async () => {
    await using home = await tempDaemonHome();
    const options = {
      env: {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
      },
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    };
    const writer = { by: 'cli', personId: null, steer: true };
    const first = await startDaemon({
      ...options,
      intervals: { settleTasksMs: DAY_MS },
    });
    let goal;

    try {
      const { projects, tasks } = first.ctx.services;
      const project = await projects.create({
        name: 'p',
        sourceKind: 'git',
        source: 'https://github.com/acme/p.git',
        defaultBranch: 'main',
        pushBranches: true,
        providerOverrides: { gitPolicy: { delivery: 'pull-request' } },
      });
      goal = await tasks.addGoal({ project: project.id, title: 'g' }, writer);
      await tasks.add(
        { project: project.id, title: 'only', goal: goal.id },
        writer
      );
      const { plan } = await tasks.goalPreview(goal.id);
      await tasks.startGoal({ id: goal.id, input: { plan } }, { by: 'cli' });
    } finally {
      await first.stop();
    }

    const second = await startDaemon({
      ...options,
      intervals: { settleTasksMs: 20 },
    });

    try {
      const { tasks } = second.ctx.services;
      await waitUntil(async () => {
        const view = await tasks.goalView(goal.id);

        return view.tasks[0]?.jobId !== null;
      });
    } finally {
      await second.stop();
    }
  });

  it('gives one node the turns to settle, and looks at all now and then', async () => {
    await using t = await createTestServices();
    /** @type {[string, unknown][]} */
    const asked = [];
    /**
     * @param {string} nodeId - A node
     * @returns {() => Promise<void>} Its turn
     */
    const turnOf = nodeId =>
      createSettleTurn(
        {
          services: /** @type {Services} */ (
            /** @type {unknown} */ ({
              leases: t.services.leases,
              tasks: {
                /** @param {unknown} options - Which tasks */
                settle: async options => {
                  asked.push([nodeId, options]);
                },
              },
            })
          ),
          nodeId,
          clock: t.clock,
        },
        { settleTasksMs: 5000, settleAllTasksMs: 60_000 }
      );
    const mine = turnOf('n_a');
    const other = turnOf('n_b');
    const began = t.clock.now();

    await mine();
    await other();
    t.clock.advance(5000);
    await mine();
    t.clock.advance(55_000);
    await mine();
    t.clock.advance(31_000);
    await other();

    assert.deepEqual(asked, [
      ['n_a', {}],
      ['n_a', { since: began - 5000 }],
      ['n_a', {}],
      ['n_b', {}],
    ]);
  });

  it('reclaims expired leases on its timer', async () => {
    await using test = await startTestDaemon({
      intervals: { reclaimMs: 20 },
      queue: { leaseTtlMs: 30 },
    });
    await test.services.projects.create({
      name: 'p',
      sourceKind: 'path',
      source: '/srv/p',
    });
    const job = await test.services.queue.enqueue(
      { project: 'p', title: 't', prompt: 'x' },
      { by: 'test' }
    );
    await test.services.queue.lease({ nodeId: 'n_dead' });

    const requeued = await test.daemon.ctx.events.waitFor(
      'job.requeued',
      event => event.subjectId === job.id,
      2000
    );

    assert.equal(requeued?.data.reason, 'connection');
  });

  it('ends the tokens of people an older version demoted, at start and hourly', async () => {
    await using home = await tempDaemonHome();
    const options = {
      env: {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
      },
      log: createLogger({ level: 'silent' }),
      modules: [],
      handleSignals: false,
    };
    const first = await startDaemon(options);
    const { url } = first.config.store;
    /** @type {string[]} */
    const tokens = [];

    for (const name of ['Stays', 'Early', 'Late']) {
      const { people, tokens: api } = first.ctx.services;
      const { id } = await people.create({ name, roles: ['owner'] });
      const made = await api.create({
        label: name,
        role: 'node',
        ownerId: id,
      });
      tokens.push(made.token);
    }

    await first.stop();

    /**
     * Takes someone's owner role as a version without the check would.
     *
     * @param {string} name - The person
     * @returns {Promise<void>}
     */
    const demote = async name => {
      const store = openStore({ driver: 'sqlite', url });
      await store.run('UPDATE people SET roles = ? WHERE name = ?', [
        JSON.stringify(['member']),
        name,
      ]);
      await store.close();
    };

    await demote('Early');
    const second = await startDaemon({
      ...options,
      intervals: { housekeepingMs: 20 },
    });

    try {
      /**
       * Which of the tokens still work.
       *
       * @returns {Promise<boolean[]>} Whether each does
       */
      const alive = async () => {
        /** @type {boolean[]} */
        const results = [];

        for (const token of tokens) {
          const identity = await second.ctx.services.tokens.verify(token);
          results.push(identity !== null);
        }

        return results;
      };

      const atStart = await alive();
      assert.deepEqual(atStart, [true, false, true]);
      await demote('Late');
      await waitUntil(
        async () => {
          const [, , late] = await alive();

          return !late;
        },
        { what: 'the hourly sweep' }
      );
      const left = await alive();
      assert.deepEqual(left, [true, false, false]);
    } finally {
      await second.stop();
    }
  });

  it('refuses a seeded chat channel nobody reviewed the terms of', async () => {
    await using home = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const loaded = await loadBootstrapConfig({ env });
    const channels = [{ id: 'team', platform: 'telegram' }];
    const seed = { ...loaded.seed, settings: { messaging: { channels } } };
    await assert.rejects(
      async () => {
        const daemon = await startDaemon({
          env,
          config: { ...loaded, seed },
          log: createLogger({ level: 'silent' }),
          modules: [],
          handleSignals: false,
        });
        await daemon.stop();
      },
      { code: 'E_INVALID', message: /^Review new integrations with/ }
    );
  });

  it('starts without a seeded account that was renamed or removed since', async () => {
    await using home = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const loaded = await loadBootstrapConfig({ env });
    const accounts = ['day', 'night'].map(label => ({
      provider: /** @type {const} */ ('codex'),
      label,
      authKind: /** @type {const} */ ('cli_login'),
    }));
    /** @type {{ accounts?: string[] }[]} */
    let lines = [];
    /**
     * Starts the daemon, lets a person change the accounts and stops it.
     *
     * @param {typeof loaded.seed} seed - The seed in its configuration
     * @param {(accounts: AccountsService) => Promise<unknown>} [change] - What
     * the person does
     * @returns {Promise<{ names: string[], skipped: string[] }>} The accounts
     * at the start, and those of the seed it warned of
     */
    const start = async (seed, change) => {
      lines = [];
      const daemon = await startDaemon({
        env,
        config: { ...loaded, seed },
        log: createLogger({
          level: 'warn',
          destination: { write: line => void lines.push(JSON.parse(line)) },
        }),
        modules: [],
        handleSignals: false,
      });
      try {
        const service = daemon.ctx.services.accounts;
        const list = await service.list();
        await change?.(service);

        return {
          names: list
            .map(({ provider, label }) => `${provider}/${label}`)
            .toSorted(),
          skipped: lines.flatMap(line => line.accounts ?? []),
        };
      } finally {
        await daemon.stop();
      }
    };

    /** @type {string[]} */
    const ids = [];
    await start(loaded.seed, async service => {
      for (const account of accounts) {
        const { id } = await service.create(account);
        ids.push(id);
      }
      // Another provider's account of the same label is not the seeded one.
      await service.create({
        provider: 'claude',
        label: 'day',
        authKind: 'cli_login',
      });
    });
    const [day, night] = ids;
    const seed = { ...loaded.seed, accounts };
    const seeded = await start(seed, service =>
      service.update(day, { label: 'early' })
    );
    assert.deepEqual(seeded, {
      names: ['claude/day', 'codex/day', 'codex/night'],
      skipped: [],
    });
    const renamed = await start(seed, service => service.remove(night));
    assert.deepEqual(renamed, {
      names: ['claude/day', 'codex/early', 'codex/night'],
      skipped: ['codex/day'],
    });
    const removed = await start(seed);
    assert.deepEqual(removed, {
      names: ['claude/day', 'codex/early'],
      skipped: ['codex/day', 'codex/night'],
    });
  });

  it('replaces a stale socket but refuses to start next to a live daemon', async () => {
    await using home = await tempDaemonHome();
    await using other = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    const socket = home.socket;
    await mkdir(dirname(socket), { recursive: true });
    const child = spawn(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.stdout.write('up'))`,
    ]);
    await once(/** @type {Readable} */ (child.stdout), 'data');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await access(socket);
    const config = await loadBootstrapConfig({ env });
    const log = createLogger({ level: 'silent' });
    const first = await startDaemon({
      env,
      config,
      log,
      modules: [],
      handleSignals: false,
    });
    try {
      await assert.rejects(
        startDaemon({ env, config, log, modules: [], handleSignals: false }),
        {
          code: 'E_CONFLICT',
          message: `a Vespiary daemon is already running for ${home.path} (pid ${process.pid})`,
        }
      );
      const port = new URL(first.url).port;
      const otherEnv = {
        VESPIARY_HOME: other.path,
        VESPIARY_LISTEN: `127.0.0.1:${port}`,
        VESPIARY_SOCKET: other.socket,
      };
      const otherConfig = await loadBootstrapConfig({ env: otherEnv });
      await assert.rejects(
        startDaemon({
          env: otherEnv,
          config: otherConfig,
          log,
          modules: [],
          handleSignals: false,
        }),
        {
          code: 'E_CONFLICT',
          message: new RegExp(`127\\.0\\.0\\.1:${port} is already in use`),
        }
      );
    } finally {
      await first.stop();
    }
  });

  it('prints its version from the CLI', async () => {
    const { stdout } = await run(process.execPath, [BIN, 'version']);
    assert.equal(stdout.trim(), VERSION);
  });
});
