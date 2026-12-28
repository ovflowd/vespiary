import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createLogger } from '#core/logger.mjs';
import { runCommand } from '#core/process.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { VERSION } from '#core/version.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { childProcPid, namespaceIds, readProc } from '#test/proc.mjs';
import {
  freePort,
  requiresSshd,
  sshKey,
  startSshMachine,
} from '#test/ssh-machine.mjs';
import { socketDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as constants from '../constants.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { CommandResult } from '../../core/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */

// The real one may be in use on the machine that runs the tests.
const PORT = await freePort();
mock.module('../constants.mjs', {
  namedExports: { ...constants, FORWARD_PORT: PORT },
});

const { expectJson, startTestDaemon } = await import('#test/daemon.mjs');
const { createTestServices } = await import('#test/services.mjs');
const { createClusterModule } = await import('../index.mjs');
const { noteState } = await import('../forward-state.mjs');
const { createForwardsModule, retryMs } = await import('../forwards.mjs');
const { createRemoteQueueClient } = await import('../remote-queue.mjs');

const THERE = `http://127.0.0.1:${PORT}`;
const skip = await requiresSshd();

/** @typedef {Awaited<ReturnType<typeof startSshMachine>>} SshMachine */

/**
 * Whether the primary answers the machine.
 *
 * @returns {Promise<boolean>} True when it does
 */
const reaches = async () => {
  try {
    const response = await fetch(`${THERE}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });

    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Waits until the primary answers the machine again.
 *
 * @param {string} what - After what
 * @returns {Promise<number>} How long that took, in ms
 */
const untilReached = async what => {
  const started = Date.now();
  await waitUntil(reaches, {
    what: `the primary to be reached ${what}`,
    timeoutMs: 30_000,
  });

  return Date.now() - started;
};

const untilLost = () =>
  waitUntil(
    async () => {
      const reached = await reaches();
      return !reached;
    },
    { what: 'the connection to end', timeoutMs: 30_000 }
  );

/**
 * @param {number} pid - A process
 * @returns {boolean} Whether the process is alive.
 */
const isRunning = pid => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/**
 * Ends a process of this test.
 *
 * @param {ChildProcess} child - The process
 * @param {NodeJS.Signals} signal - How
 */
const end = async (child, signal) => {
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
};

/**
 * @param {string} token - What the machine joins with
 * @returns {Promise<RemoteQueueClient>} The joined node's client.
 */
const joinNode = async token => {
  const client = createRemoteQueueClient({ primaryUrl: THERE, token });
  await client.join({ nodeId: 'n_gpubox', name: 'gpu-box', version: VERSION });

  return client;
};

/**
 * The ssh processes that a process runs.
 *
 * @param {number} pid - The process
 * @returns {Promise<number[]>} Their numbers
 */
const sshOf = async pid => {
  // procfs can be mounted in an outer namespace. Look up the parent
  // there, but signal only children with a PID in our own namespace.
  const self = namespaceIds(readProc('self/status'), 'NSpid');
  const parent = pid === process.pid ? self[0] : childProcPid(pid);
  assert.ok(parent);
  const text = await readFile(
    `/proc/${parent}/task/${parent}/children`,
    'utf8'
  );
  const found = [];
  for (const child of text.split(' ').filter(Boolean)) {
    const name = await readFile(`/proc/${child}/comm`, 'utf8').catch(() => '');
    if (name === 'ssh\n') {
      const local = namespaceIds(readProc(`${child}/status`), 'NSpid')[
        self.length - 1
      ];
      assert.ok(local > 1);
      found.push(local);
    }
  }

  return found;
};

/**
 * Ends the ssh of this process and waits until the next one is up.
 *
 * @returns {Promise<number>} How long that took, in ms
 */
const killSsh = async () => {
  const [ssh] = await sshOf(process.pid);
  process.kill(Number(ssh), 'SIGKILL');
  await untilLost();

  return untilReached('after ssh was killed');
};

describe('the tries to connect to a node', () => {
  it('come ever less often, but bring a machine back within half a minute', () => {
    const waits = [0, 1, 2, 3, 4, 5, 100].map(failures => retryMs(failures, 0));

    assert.deepEqual(
      waits,
      [1, 2, 4, 8, 16, 20, 20].map(seconds => seconds * 1000)
    );
  });

  it('become rare when only a person can help, before the machine bans the primary', () => {
    const waits = [1, 2, 3, 4, 5].map(refusals =>
      retryMs(refusals - 1, refusals)
    );

    assert.deepEqual(
      waits,
      [1, 2, 4, 600, 600].map(seconds => seconds * 1000)
    );
  });

  it('start with nothing known of the time before a crash', async () => {
    await using t = await createTestServices();
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({ ...t, log: createLogger({ level: 'silent' }) })
    );
    const state = { state: /** @type {const} */ ('connected'), since: 1 };
    await noteState(ctx, { id: 't_1' }, { ...state, error: null });
    const forwards = createForwardsModule();

    await forwards.start?.(ctx);
    await forwards.stop?.();

    const left = await t.services.kv.keys('cluster-forward-states');
    assert.deepEqual(left, []);
  });
});

describe('the SSH connection to a node', { skip }, () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {SshMachine} */
  let machine;

  before(async () => {
    primary = await startTestDaemon({
      modules: [createClusterModule(), createForwardsModule()],
    });
  });

  after(() => primary.stop());

  afterEach(async () => {
    const forwards = await list();
    for (const { id } of forwards) {
      await primary.services.tokens.revoke(id);
    }
    const nodes = await primary.services.nodes.list();
    for (const node of nodes.filter(({ role }) => role === 'satellite')) {
      await primary.services.nodes.remove(node.id, { by: 'test' });
    }
    await waitUntil(async () => {
      const left = await sockets();
      return left.length === 0;
    });
    await machine?.[Symbol.asyncDispose]();
  });

  /**
   * The primary's entrances for its nodes.
   *
   * @returns {Promise<string[]>} The paths of the sockets.
   */
  const sockets = async () => {
    const names = await readdir(dirname(primary.socket));
    return names.filter(name => /^t_.*\.sock$/.test(name));
  };

  /** @returns {Promise<any[]>} What the primary says of its connections */
  const list = async () => {
    const response = await primary.adminFetch('/api/v1/nodes/forwards');
    const { forwards } = await expectJson(response, 200);

    return forwards;
  };

  /**
   * @param {Record<string, unknown>} body - What `nodes add` asks for
   * @returns {Promise<any>} The answer of the primary.
   */
  const addNode = async body => {
    const response = await primary.adminFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      body: { name: 'gpu-box', ...body },
    });

    return expectJson(response, 201);
  };

  /**
   * A node to be, whose machine lets the primary in.
   * @returns {Promise<any>} The node and its machine.
   */
  const connected = async () => {
    machine = await startSshMachine();
    const created = await addNode({ forward: machine.target });
    await machine.allow(created.forward.publicKey);
    await untilReached('at first');
    // The port is there a moment before the primary knows that it is.
    await says('connected');

    return created;
  };

  /**
   * Waits for what the primary says of its one connection.
   *
   * @param {string} state - Its state
   * @param {RegExp} [error] - And why
   */
  const says = async (state, error = /^/) => {
    /** @type {any} */
    let forward;
    try {
      await waitUntil(
        async () => {
          [forward] = await list();
          return forward.state === state && error.test(forward.error ?? '');
        },
        { timeoutMs: 20_000 }
      );
    } catch {
      assert.fail(`not ${state} ${error}: ${JSON.stringify(forward)}`);
    }
  };

  it('lets a machine that cannot open the primary join and work as a node', async () => {
    const created = await connected();
    assert.equal(created.url, THERE);
    assert.deepEqual(created.warnings, []);
    assert.match(created.command, new RegExp(`--join ${THERE} `));

    const code = createRemoteQueueClient({
      primaryUrl: THERE,
      token: created.token.token,
    });
    await code.info();
    const swap = await fetch(`${THERE}/api/v1/cluster/node-token`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.token.token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const { token } = await expectJson(swap, 200);
    const client = await joinNode(token);
    await client.nodeHeartbeat({});

    const response = await primary.adminFetch('/api/v1/cluster/status');
    const { nodes } = await expectJson(response, 200);
    const node = nodes.find(
      (/** @type {any} */ item) => item.id === 'n_gpubox'
    );
    const { user, port } = machine.target;
    const target = `${user}@127.0.0.1:${port}`;
    assert.equal(node.forward.state, 'connected');
    assert.equal(node.forward.target, target);
    assert.equal(node.forward.error, null);
    assert.ok(node.forward.since <= Date.now());
    assert.equal(node.address, `ssh://${target}`);
    const note = await stat(join(machine.home, 'forward.pid'));
    assert.equal(note.mode & 0o777, 0o600);

    // The connection goes with the token that the code became.
    await killSsh();
  });

  it('comes back when ssh is killed, and when sshd there restarts', async t => {
    await connected();

    const killed = await killSsh();

    await machine.stop();
    await says(
      'down',
      /^The machine does not answer the primary( \([^()]+\))?\. Is it on/
    );
    await machine.start();
    const restarted = await untilReached('after sshd restarted');
    t.diagnostic(`back after ${killed} ms, and after ${restarted} ms`);
    await says('connected');
  });

  it('comes back ever later when something ends it right away each time', async () => {
    await connected();

    const first = await killSsh();
    await says('connected');
    const second = await killSsh();

    assert.ok(second > first + 500, `${first} ms, then ${second} ms`);
  });

  it('comes back when the line froze and the machine still holds the port', async t => {
    await connected();

    machine.freeze();
    const frozen = Date.now();
    await says('down', /broke/);
    const noticed = Date.now() - frozen;
    machine.thaw();
    const back = await untilReached('after the line froze');
    t.diagnostic(`noticed after ${noticed} ms, back ${back} ms after`);
    assert.ok(noticed < 18_000, `${noticed} ms`);
    assert.ok(back < 15_000, `${back} ms`);
  });

  it('lets the key do nothing but this', async () => {
    const created = await connected();
    await joinNode(created.token.token);
    const { port, user } = machine.target;
    const key = join(machine.dir, 'stolen');
    const secret = await primary.services.forwards.privateKey(created.token.id);
    await writeFile(key, secret, { mode: 0o600 });
    const [ssh] = await sshOf(process.pid);
    // The port is free for whoever has the key.
    await primary.services.forwards.update('n_gpubox', null);
    process.kill(Number(ssh), 'SIGKILL');
    await untilLost();

    const options = [
      'BatchMode=yes',
      'ExitOnForwardFailure=yes',
      'IdentityAgent=none',
      `IdentityFile=${key}`,
      `Port=${port}`,
      'StrictHostKeyChecking=no',
      `User=${user}`,
      'UserKnownHostsFile=/dev/null',
    ].flatMap(option => ['-o', option]);
    const as = ['-F', '/dev/null', ...options];
    /**
     * @param {string[]} args - What to ask for
     * @returns {Promise<CommandResult>} The command's result.
     */
    const run = args =>
      runCommand('ssh', [...as, '-T', ...args], {
        input: '',
        timeoutMs: 10_000,
      });
    const secretFile = join(machine.dir, 'secret');
    const other = await freePort();

    const command = await run(['127.0.0.1', `echo ran > ${secretFile}`]);
    assert.equal(command.stdout, 'ready\n', 'only the script runs');
    await assert.rejects(readFile(secretFile));

    for (const [what, where] of [
      ['another port', `127.0.0.1:${other}`],
      ['a public address', `0.0.0.0:${PORT}`],
    ]) {
      const refused = await run(['-R', `${where}:127.0.0.1:1`, '127.0.0.1']);
      assert.notEqual(refused.code, 0, what);
      assert.match(refused.stderr, /remote port forwarding failed/, what);
    }

    /** @type {(string | undefined)[]} */
    const heard = [];
    await using cleanup = new AsyncDisposableStack();
    const services = await socketDirectory('vsp-s-', 'service.sock');
    cleanup.use(services);
    const path = join(services.path, 'service.sock');
    for (const where of [{ port: other, host: '127.0.0.1' }, { path }]) {
      const service = createServer((request, response) => {
        heard.push(request.url);
        response.end();
      }).listen(where);
      cleanup.defer(() => {
        service.close();
      });
      await once(service, 'listening');
    }

    /**
     * Asks something that only the machine can reach for a page.
     *
     * @param {string} target - Where it is
     * @param {string} page - The page
     * @returns {Promise<string>} What ssh complained of
     */
    const reach = async (target, page) => {
      const entry = await freePort();
      const child = spawn(
        'ssh',
        [...as, '-N', '-L', `127.0.0.1:${entry}:${target}`, '127.0.0.1'],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
      await waitUntil(async () => {
        const socket = connect(entry, '127.0.0.1');
        let opened = true;
        try {
          // It rejects when the socket fails instead.
          await once(socket, 'connect');
        } catch {
          opened = false;
        }
        socket.on('error', () => {});
        socket.write(`GET /${page} HTTP/1.0\r\n\r\n`);

        return opened;
      });
      await waitUntil(
        () => /open failed/.test(stderr) || heard.includes(`/${page}`),
        { what: `an answer of ${target}` }
      );
      await end(child, 'SIGKILL');

      return stderr;
    };

    const tcp = await reach(`127.0.0.1:${other}`, 'tcp');
    assert.match(tcp, /open failed/);
    const unix = await reach(path, 'unix');
    assert.match(unix, /open failed/);
    assert.deepEqual(heard, []);

    // A key without these limits does get there.
    await writeFile(
      join(machine.dir, 'authorized_keys'),
      `${created.forward.publicKey}\n`
    );
    await reach(`127.0.0.1:${other}`, 'tcp');
    await reach(path, 'unix');
    assert.deepEqual(heard, ['/tcp', '/unix']);
  });

  for (const [how, finish] of /** @type {const} */ ([
    [
      'its node is removed',
      () => primary.services.nodes.remove('n_gpubox', { by: 'test' }),
    ],
    [
      'its token is revoked',
      (/** @type {string} */ id) => primary.services.tokens.revoke(id),
    ],
  ])) {
    it(`ends when ${how}, and its key with it`, async () => {
      const { token } = await connected();
      await joinNode(token.token);
      const [forward] = await list();
      assert.equal(forward.nodeId, 'n_gpubox');

      await finish(token.id);

      await untilLost();
      const left = await list();
      assert.deepEqual(left, []);
      await assert.rejects(primary.services.forwards.privateKey(token.id), {
        code: 'E_NOT_FOUND',
      });
      const keys = await primary.services.kv.keys('cluster-forwards');
      assert.deepEqual(keys, []);
      // Forgotten only once the connection has ended.
      await waitUntil(
        async () => {
          const states = await primary.services.kv.keys(
            'cluster-forward-states'
          );
          return states.length === 0;
        },
        { what: 'its state to be forgotten' }
      );
    });
  }

  it('says why it is down, and is back once that is mended', async () => {
    const created = await connected();
    await joinNode(created.token.token);
    /**
     * @param {Record<string, unknown> | null} forward - Where it is now
     * @returns {Promise<any>} The answer of the primary.
     */
    const move = async forward => {
      const response = await primary.adminFetch(
        '/api/v1/nodes/n_gpubox/forward',
        { method: 'PATCH', body: { forward } }
      );

      return expectJson(response, 200);
    };

    // Set up anew.
    const { target } = machine;
    const hostKey = await sshKey(join(machine.dir, 'other'));
    await move({ ...target, hostKey });
    const [forward] = await list();
    assert.notEqual(forward.state, 'connected', 'that is where it was');
    await says('down', /SSH key changed, so nothing was sent/);
    const moved = await move(target);
    assert.deepEqual(moved.forward.publicKey, created.forward.publicKey);
    await says('connected');

    // Its line is gone.
    const line = join(machine.dir, 'authorized_keys');
    const text = await readFile(line, 'utf8');
    await writeFile(line, '');
    await move(target);
    await says('down', /refused Vespiary's key.*authorized_keys/);

    // Something else has the port.
    const other = createServer().listen(PORT, '127.0.0.1');
    await once(other, 'listening');
    await writeFile(line, text);
    await says('down', new RegExp(`did not give the primary port ${PORT}`));
    other.close();
    await says('connected');

    const [entry] = await primary.services.audit.list({
      action: 'node.forward',
    });
    assert.equal(entry?.target, 'n_gpubox');
    assert.deepEqual(entry?.data, {
      sshTo: `${target.user}@127.0.0.1:${target.port}`,
    });

    const ended = await move(null);
    assert.deepEqual(ended, { forward: null });
    await untilLost();
    const again = await primary.adminFetch('/api/v1/nodes/n_gpubox/forward', {
      method: 'PATCH',
      body: { forward: target },
    });
    assert.equal(again.status, 404);
  });

  it('goes on when the store fails', async t => {
    machine = await startSshMachine();
    const { forwards, kv } = primary.services;
    const read = t.mock.method(forwards, 'privateKey', async () => {
      throw new Error('the store is busy');
    });
    const created = await addNode({ forward: machine.target });
    await machine.allow(created.forward.publicKey);
    await says('down', /could not start the connection\. Its log says why/);
    read.mock.restore();
    const { set } = kv;
    const write = t.mock.method(
      kv,
      'set',
      async (/** @type {any[]} */ ...args) => {
        if (args[0] === 'cluster-forward-states') {
          throw new Error('the store is busy');
        }
        return set(.../** @type {Parameters<typeof set>} */ (args));
      }
    );

    await untilReached('without a note of it');
    await killSsh();
    write.mock.restore();
  });

  it('comes back when the primary is killed or restarts, and leaves no key', async t => {
    machine = await startSshMachine();
    await using home = await tempDaemonHome();
    await using cleanup = new AsyncDisposableStack();
    const script = fileURLToPath(
      import.meta.resolve('#test/forward-primary.mjs')
    );
    const start = async () => {
      const child = spawn(
        process.execPath,
        [
          '--experimental-test-module-mocks',
          '--no-warnings',
          script,
          home.path,
          home.socket,
          String(PORT),
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      );
      cleanup.defer(() => {
        child.kill();
      });
      const [up] = await once(child.stdout, 'data');
      assert.equal(String(up), 'up\n');

      return child;
    };
    const runFiles = join(home.path, 'sources', 'run');

    let child = await start();
    const response = await socketFetch(
      home.socket,
      '/api/v1/nodes/join-tokens',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ forward: machine.target }),
      }
    );
    const { forward } = await expectJson(response, 201);
    await machine.allow(forward.publicKey);
    await untilReached('at first');
    const noKeys = () =>
      waitUntil(
        async () => {
          const names = await readdir(runFiles);

          return names.length === 0;
        },
        { what: 'the keys on disk to go' }
      );
    await noKeys();

    // With a connection in use, ssh outlives the daemon that started it.
    const { hostname, port } = new URL(THERE);
    const busy = connect(Number(port), hostname);
    busy.on('error', () => {});
    await once(busy, 'connect');
    busy.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n');
    await once(busy, 'data');
    // As a crash leaves it while ssh starts.
    await mkdir(join(runFiles, 'op-crash'));
    await writeFile(join(runFiles, 'op-crash', 'key'), 'secret');
    await mkdir(join(runFiles, 'vespiary-key-crash'));
    const old = await sshOf(Number(child.pid));
    await end(child, 'SIGKILL');

    child = await start();
    const killed = await untilReached('after the primary was killed');
    // Through the ssh that outlived it at first, until the new one ends that.
    await noKeys();
    busy.destroy();
    await waitUntil(() => old.every(pid => !isRunning(pid)), {
      what: 'the ssh of the killed primary to end',
    });

    const ssh = await sshOf(Number(child.pid));
    await end(child, 'SIGTERM');
    assert.ok(ssh.length === 1 && !isRunning(Number(ssh[0])));
    child = await start();
    const restarted = await untilReached('after the primary restarted');
    t.diagnostic(`back after ${killed} ms, and after ${restarted} ms`);
    await end(child, 'SIGTERM');
  });
});
