import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  open,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createConnection, createServer as createRawServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { gitPolicySchema } from '#config/sections/git-policy.mjs';
import { mergeQueueSchema } from '#config/sections/merge-queue.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';

import { requirements } from '../completion-gate.mjs';
import { runGitHooks } from '../git-hooks.mjs';
import { startEgress } from '../hook-egress.mjs';
import { launchSpecSchema } from '../schemas.mjs';
import { createSupervisor } from '../supervisor.mjs';

/** @import { ClientRequest, IncomingMessage } from 'node:http' */
/** @import { AddressInfo, Socket } from 'node:net' */
/** @import { TestContext } from 'node:test' */

/** What the command of a hook does: asks the server through the proxy, if it
 * has one, and on its own, and writes down what answered. */
const PROBE = `
const http = require('node:http');
const fs = require('node:fs');
const [port, ...hosts] = process.argv.slice(1);
const ask = options => new Promise(done => {
  const sent = http.request(options, answer => {
    let body = '';
    answer.on('data', chunk => (body += chunk));
    answer.on('end', () => done(answer.statusCode === 200 ? body : String(answer.statusCode)));
  });
  sent.on('error', error => done(error.code));
  sent.end();
});
const tunnel = (proxy, host) => new Promise(done => {
  const sent = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: host + ':' + port });
  sent.on('connect', (answer, socket) => {
    if (answer.statusCode !== 200) {
      socket.destroy();
      return done(String(answer.statusCode));
    }
    // Through the socket of the tunnel, which ends with the answer.
    ask({ createConnection: () => socket, host, port, path: '/', headers: { connection: 'close' } }).then(done);
  });
  sent.on('error', error => done(error.code));
  sent.end();
});
(async () => {
  const seen = { direct: await ask({ agent: false, host: '127.0.0.1', port, path: '/' }) };
  if (process.env.HTTP_PROXY) {
    const proxy = new URL(process.env.HTTP_PROXY);
    seen.local = process.env.NO_PROXY;
    for (const host of hosts) {
      seen['tunnel ' + host] = await tunnel(proxy, host);
      seen['plain ' + host] = await ask({
        agent: false, host: proxy.hostname, port: proxy.port,
        path: 'http://' + host + ':' + port + '/', headers: { host: 'elsewhere.test' },
      });
    }
  }
  fs.writeFileSync('seen.json', JSON.stringify(seen));
})();
`;

/**
 * @param {TestContext} t - Ends the server
 * @returns {Promise<number>} The port of a server outside of every sandbox
 */
const outside = async t => {
  const server = createServer((incoming, response) =>
    response.end(`answered ${incoming.headers.host?.split(':')[0]}`)
  );
  server.listen(0, '127.0.0.1');
  const listening = once(server, 'listening');
  await listening;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return /** @type {AddressInfo} */ (server.address()).port;
};

/** Holds a tunnel through the proxy open, and marks that it has one. */
const HOLD = `
const proxy = new URL(process.env.HTTP_PROXY);
const sent = require('node:http').request({
  host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: '127.0.0.1:' + process.argv[1],
});
sent.on('connect', () => require('node:fs').writeFileSync('held', ''));
sent.end();
setInterval(() => {}, 1000);
`;

/**
 * @param {TestContext} t - Ends the server and the proxy
 * @param {(socket: Socket) => void} answer - What the listed host does with a
 * request
 * @returns {Promise<{ egress: Awaited<ReturnType<typeof startEgress>>, ask: () => ClientRequest, path: string }>}
 * The proxy of that one host, and a plain request through it
 */
const behind = async (t, answer) => {
  const server = createRawServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => answer(socket));
  });
  server.listen(0, '127.0.0.1');
  const listening = once(server, 'listening');
  await listening;
  const egress = await startEgress(['127.0.0.1'], () => {});
  t.after(async () => {
    server.close();
    await egress.close();
  });
  const { port } = /** @type {AddressInfo} */ (server.address());
  const path = `http://127.0.0.1:${port}/`;
  const ask = () => {
    const sent = request({ socketPath: egress.socket, path, agent: false });
    sent.on('error', () => {});
    sent.end();
    return sent;
  };
  return { egress, ask, path };
};

/**
 * @param {Record<string, unknown>} policy - Instance policy
 * @param {Record<string, unknown>} [own] - What the project sets
 * @returns {unknown[]} What each push command of a job may reach
 */
const reach = (policy, own) => {
  const project = {
    source: 'https://example.org/demo.git',
    providerOverrides: own ? { gitPolicy: own } : {},
  };
  const job = { mode: 'rw', kind: 'agent', metadata: {}, project };
  const settings = /** @type {any} */ ({
    mergeQueue: mergeQueueSchema.parse(undefined),
    gitPolicy: gitPolicySchema.parse({
      repoPrePush: true,
      prePush: [
        { command: ['lint'] },
        { command: ['fetch'], network: true },
        { command: ['test'], network: false },
      ],
      ...policy,
    }),
  });
  const { prePush } = requirements(
    /** @type {any} */ ({ state: { job, push: true } }),
    /** @type {any} */ ({ isGit: true }),
    settings
  );
  return prePush.map(({ network, hosts }) => hosts ?? network ?? false);
};

/**
 * Runs the probe as the one push command of a job, in its real sandbox.
 *
 * @param {TestContext} t - The test
 * @param {Record<string, unknown>} hook - What the command may reach
 * @param {string[]} [hosts] - What it asks the proxy for
 * @returns {Promise<{ problem: string | null, seen: any, log: string }>} How
 * it ended and what answered
 */
const probe = async (t, hook, hosts = []) => {
  const port = await outside(t);
  const dir = await mkdtempDisposable(join(tmpdir(), 'vsp-hook-net-'));
  t.after(() => dir.remove());
  const real = await realpath(dir.path);
  const cwd = join(real, 'work');
  await mkdir(join(cwd, '.git', 'hooks'), { recursive: true });
  await writeFile(join(cwd, '.git', 'config'), '');
  const command = [process.execPath, '-e', PROBE, String(port), ...hosts];
  const launch = launchSpecSchema.parse({
    version: 1,
    jobId: 'hooks',
    attempt: 'first',
    provider: 'claude',
    parser: 'claude',
    model: null,
    command: process.execPath,
    args: [],
    cwd,
    stdin: 'ignore',
    timeoutMs: 60_000,
    shared: true,
    prePush: [{ command, timeoutSeconds: 60, ...hook }],
  });
  const toolchain = ['--ro-bind', process.execPath, process.execPath];
  using supervisor = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(dir.path, 'stop'),
  });
  const { run } = supervisor;
  // A Node.js outside of /usr is not in the sandbox of a hook by itself.
  supervisor.run = (program, args, ...rest) => {
    const at = args.indexOf('--chdir');
    const all = [...args.slice(0, at), ...toolchain, ...args.slice(at)];
    return run(program, all, ...rest);
  };
  const file = join(dir.path, 'log');
  await using log = await open(file, 'a');
  const problem = await runGitHooks(launch, supervisor, log, {
    PATH: SYSTEM_PATH,
  });
  const text = await readFile(file, 'utf8');
  const answer = await readFile(join(cwd, 'seen.json'), 'utf8').catch(
    () => null
  );
  return { problem, seen: answer && JSON.parse(answer), log: text };
};

it('gives a push command no network', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { problem, seen, log } = await probe(t, {});
  assert.equal(problem, null, log);
  assert.deepEqual(seen, { direct: 'ECONNREFUSED' });
});

it('gives a push command all traffic where it may', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { problem, seen, log } = await probe(t, { network: true });
  assert.equal(problem, null, log);
  assert.deepEqual(seen, { direct: 'answered 127.0.0.1' });
});

it('lets a push command reach the listed hosts and no other', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const { problem, seen, log } = await probe(t, { hosts: ['127.0.0.1'] }, [
    '127.0.0.1',
    'localhost',
  ]);
  assert.equal(problem, null, log);
  assert.deepEqual(seen, {
    direct: 'ECONNREFUSED',
    local: 'localhost,127.0.0.1,::1',
    'tunnel 127.0.0.1': 'answered 127.0.0.1',
    // The name in the address counts, not the one the command asks for.
    'plain 127.0.0.1': 'answered 127.0.0.1',
    'tunnel localhost': '403',
    'plain localhost': '403',
  });
  assert.equal(
    log.match(/hook network: localhost is not a listed host/g)?.length,
    1
  );
});

it('ends a push command as it ends behind the proxy', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const failing = await probe(t, {
    command: ['/bin/sh', '-c', 'exit 3'],
    hosts: [],
  });
  assert.match(failing.problem ?? '', /exit code 3/);
  const missing = await probe(t, { command: ['no-such-program'], hosts: [] });
  assert.match(missing.problem ?? '', /exit code 127/);
  assert.match(missing.log, /no-such-program/);
});

it('ends a push command that left a tunnel open', async t => {
  const sandbox = await reviewSandbox(t);
  if (!sandbox) {
    return;
  }
  const port = await outside(t);
  const script =
    '"$0" -e "$1" "$2" >/dev/null 2>&1 & until test -e held; do sleep 0.1; done';
  const { problem, log } = await probe(t, {
    command: ['/bin/sh', '-c', script, process.execPath, HOLD, String(port)],
    hosts: ['127.0.0.1'],
    timeoutSeconds: 20,
  });
  assert.equal(problem, null, log);
});

it('drops what it asked a listed host once it closes', async t => {
  /** @type {PromiseWithResolvers<Socket>} */
  const asked = Promise.withResolvers();
  const { egress, ask } = await behind(t, asked.resolve);
  ask();
  const socket = await asked.promise;
  const dropped = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
  await egress.close();
  await dropped;
});

it('survives a listed host that answers wrongly', async t => {
  const odd = await behind(t, socket =>
    socket.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n')
  );
  const signal = AbortSignal.timeout(5000);
  const [answer] = await once(odd.ask(), 'response', { signal });
  assert.equal(/** @type {IncomingMessage} */ (answer).statusCode, 502);

  const short = await behind(t, socket =>
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nabc')
  );
  const [cut] = await once(short.ask(), 'response', { signal });
  const body = /** @type {IncomingMessage} */ (cut);
  body.on('error', () => {});
  body.resume();
  await once(body.socket, 'close', { signal });
});

it('outlives a request that announces a trailer it cannot send', async t => {
  const plain = await behind(t, socket =>
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')
  );
  // Node's own client refuses to send this, so it is written by hand.
  const client = createConnection(plain.egress.socket);
  client.write(
    `GET ${plain.path} HTTP/1.1\r\nHost: x\r\nTrailer: x-sum\r\nConnection: close\r\n\r\n`
  );
  const signal = AbortSignal.timeout(5000);
  const [answer] = await once(client, 'data', { signal });
  client.destroy();
  assert.match(String(answer), /^HTTP\/1\.1 200 /);
});

it('takes what push commands may reach from the policy of the project', () => {
  const hookHosts = ['registry.npmjs.org'];
  assert.deepEqual(reach({}), [false, true, false, false]);
  assert.deepEqual(reach({ hookNetwork: 'all' }), [true, true, false, true]);
  assert.deepEqual(reach({ hookNetwork: 'allowlist', hookHosts }), [
    hookHosts,
    true,
    false,
    hookHosts,
  ]);
  assert.deepEqual(reach({ hookNetwork: 'all' }, { hookNetwork: 'none' }), [
    false,
    true,
    false,
    false,
  ]);
  for (const host of ['*.example.org', 'https://a.test', 'a.test:443', '']) {
    assert.equal(
      gitPolicySchema.safeParse({ hookHosts: [host] }).success,
      false,
      host
    );
  }
});
