import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';

import { shellJoin } from '#core/shell.mjs';
import { prepareTransport } from '#git/transport.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { gitEnvironmentFrom } from '../git.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { pushJob } from '../push-job.mjs';

/**
 * @param {import('node:test').TestContext} t - Cleanup scope
 * @param {import('node:net').Server} server - Local test server
 * @returns {Promise<string>} Loopback host and port
 */
const listen = async (t, server) => {
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `127.0.0.1:${address.port}`;
};

/**
 * @param {string} root - Repository directory
 * @returns {import('node:http').RequestListener} Authenticated smart HTTP endpoint
 */
const backend = root => (req, res) => {
  if (
    req.headers.authorization !==
    `Basic ${Buffer.from('demo:secret').toString('base64')}`
  ) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const child = spawn('git', ['http-backend'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      GIT_HTTP_EXPORT_ALL: '1',
      GIT_PROJECT_ROOT: root,
      REMOTE_USER: 'demo',
      REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname.replace('/acme/demo.git', '/.git'),
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'],
      CONTENT_LENGTH: req.headers['content-length'],
    },
  });
  child.stdin.on('error', () => req.resume());
  req.pipe(child.stdin);
  /** @type {Buffer[]} */
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.on('close', () => {
    const data = Buffer.concat(chunks);
    const end = data.indexOf('\r\n\r\n');
    for (const header of data.toString('utf8', 0, end).split('\r\n')) {
      const colon = header.indexOf(':');
      res.setHeader(header.slice(0, colon), header.slice(colon + 1).trim());
    }
    res.end(data.subarray(end + 4));
  });
};

/**
 * @param {string} home - Test daemon home
 * @param {string} root - Source repository
 * @returns {Promise<import('node:https').Server>} Loopback Git server
 */
const secureBackend = async (home, root) => {
  const cert = join(home, 'cert.pem');
  const key = join(home, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  // Trust only this fixture CA in the test daemon's Git processes.
  await mkdir(join(home, 'bin'), { recursive: true });
  await writeFile(
    join(home, 'bin/git'),
    `#!/bin/sh
export PATH="\${PATH#*:}"
exec git -c http.sslCAInfo="$HOME/cert.pem" "$@"
`,
    { mode: 0o700 }
  );
  const credentials = await Promise.all([readFile(key), readFile(cert)]);
  return httpsServer(
    { key: credentials[0], cert: credentials[1] },
    backend(root)
  );
};

for (const { automatic, account } of [
  { automatic: true, account: false },
  { automatic: false, account: false },
  { automatic: true, account: true },
  { automatic: false, account: true },
]) {
  const path = automatic ? 'automatic' : 'manual';

  const auth = account ? 'HTTPS account' : 'global helper without includes';
  it(`${account ? 'authenticates' : 'refuses unverified'} ${path} push with ${auth}`, async t => {
    const h = await createExecutorHarness();
    const root = await createSourceRepo();
    h.track(root);
    const env = {
      ...process.env,
      HOME: h.paths.home,
      XDG_CONFIG_HOME: join(h.paths.home, '.config'),
      PATH: `${h.paths.home}/bin:${process.env.PATH}`,
    };
    const executor = h.executor({ env });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    let server;
    if (account) {
      server = await secureBackend(h.paths.home, root);
    } else {
      server = createServer(backend(root));
    }
    const host = await listen(t, server);
    if (account) {
      await h.services.git.createAccount({
        label: 'demo',
        host,
        hostType: 'github',
        method: 'token',
        username: 'demo',
        secret: 'secret',
        isDefault: true,
      });
    }
    const marker = join(h.paths.home, 'included-helper-ran');
    const included = join(h.paths.repo('demo'), 'included.config');
    const helper = `[credential]\n helper = "!f() { touch '${marker}'; }; f"\n`;
    // A missing account on either push path would reset its prepared helper.
    const globalHelper = account
      ? ''
      : '"!f() { echo username=demo; echo password=secret; }; f"';
    await writeFile(
      join(h.paths.home, '.gitconfig'),
      `[includeIf "gitdir:**/vespiary-publish-*/"]
 path = "${included}"
[credential]
 helper = ${globalHelper}
`
    );
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `${account ? 'https' : 'http'}://${host}/acme/demo.git`,
      pushBranches: automatic,
      setupCommand: `echo edit > edit.txt && ${shellJoin(['printf', '%s', helper])} > ${shellJoin([included])}`,
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
      { by: 'test' }
    );
    const rules = `https://${host}/api/v3/repos/acme/demo/rules/branches/${encodeURIComponent(`vespiary/${job.id}`)}`;
    const originalFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      'fetch',
      async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        if (url === `https://${host}/api/graphql`) {
          return Response.json({
            data: {
              repository: {
                branchProtectionRules: {
                  nodes: [],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          });
        }
        if (url === rules) {
          return Response.json([]);
        }
        return originalFetch(url, init);
      }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    if (!account) {
      assert.equal(done.metadata.pushed, false);
      if (automatic) {
        assert.match(done.metadata.gitError, /cannot verify branch protection/);
      } else {
        await assert.rejects(
          pushJob({ ...h.ctx, env }, job.id),
          /cannot verify branch protection/
        );
      }
      assert.equal(existsSync(marker), false);
      return;
    }
    let result = done;
    if (!automatic) {
      assert.equal(done.metadata.pushed, false);
      result = await pushJob({ ...h.ctx, env }, job.id);
    }
    assert.equal(existsSync(marker), false, 'included helper executed');
    assert.equal(
      result.metadata.pushed,
      true,
      String(result.metadata.gitError)
    );
    assert.equal(
      git(root, ['rev-parse', `vespiary/${job.id}`]),
      done.metadata.commit
    );
  });
}

it('contacts HTTPS for an SSH origin with a prepared HTTPS account', async t => {
  await using h = await createExecutorHarness();
  const cwd = await createSourceRepo();
  h.track(cwd);
  let tls = false;
  const host = await listen(
    t,
    tcpServer(socket => {
      socket.once('data', data => {
        tls = data[0] === 22;
        socket.destroy();
      });
    })
  );
  // A rule matching only the account URL must never reach the transport.
  await writeFile(
    join(h.paths.home, '.gitconfig'),
    `[url "file:///unreachable/"]\n insteadOf = https://${host}/\n`
  );
  const source = `ssh://git@${host}/org/repo.git`;
  git(cwd, ['remote', 'add', 'origin', source]);
  const project = {
    sourceKind: /** @type {const} */ ('git'),
    source,
    defaultBranch: 'main',
  };
  const options = {
    cwd,
    env: gitEnvironmentFrom({
      ...process.env,
      HOME: h.paths.home,
      GIT_SSH_COMMAND: 'false',
    }),
  };
  const account = {
    kind: /** @type {const} */ ('https'),
    host,
    username: 'demo',
    password: 'secret',
    expiresAt: null,
  };
  const prepared = await prepareTransport(h.paths.home, account);
  const id = 'j_0123456789012345678901';
  const identity = await repositoryIdentity(project, options);
  await assert.rejects(
    publish({
      project,
      options,
      account,
      env: { ...options.env, ...prepared.env },
      id,
      branch: `vespiary/${id}`,
      commit: git(cwd, ['rev-parse', 'HEAD']),
      identity,
    })
  );
  assert.ok(tls, 'expected TLS handshake');
});
