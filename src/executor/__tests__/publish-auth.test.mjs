import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

import { pathExists } from '#core/fs.mjs';
import { shellJoin } from '#core/shell.mjs';
import { prepareTransport } from '#git/transport.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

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
 * Exercise Gitea's branch protection and pull endpoints against the actual pushed tip.
 * @param {string} root - Source repository
 * @param {import('node:http').IncomingMessage} req - API request
 * @param {import('node:http').ServerResponse} res - API response
 */
const giteaApi = async (root, req, res) => {
  assert.equal(req.headers.authorization, 'token secret');
  const url = new URL(req.url ?? '/', 'https://localhost');
  const prefix = '/api/v1/repos/acme/demo';
  if (url.pathname === `${prefix}/branch_protections`) {
    return res.end(JSON.stringify([{ rule_name: 'main' }]));
  }
  if (url.pathname.startsWith(`${prefix}/branches/`)) {
    const name = decodeURIComponent(url.pathname.slice(prefix.length + 10));
    const id = git(root, ['rev-parse', name]);
    return res.end(
      JSON.stringify({
        name,
        protected: false,
        commit: { id, message: 'Edit' },
      })
    );
  }
  assert.equal(url.pathname, `${prefix}/pulls`);
  if (req.method === 'GET') {
    return res.end('[]');
  }
  assert.equal(req.method, 'POST');
  let payload = '';
  for await (const chunk of req) {
    payload += String(chunk);
  }
  const { head, base } = JSON.parse(payload);
  assert.match(head, /^vespiary\/j_/);
  assert.equal(base, 'main');
  res.writeHead(201);
  return res.end(
    JSON.stringify({
      number: 42,
      head: { ref: head, repo_id: 1 },
      base: { ref: 'main', repo_id: 1 },
      state: 'open',
      merged: false,
    })
  );
};

/**
 * @param {import('node:test').TestContext} t - Cleanup scope
 * @param {string} home - Test daemon home
 * @param {string} root - Source repository
 * @param {import('node:http').RequestListener} [api] - Alternate host API
 * @returns {Promise<import('node:https').Server>} Loopback Git server
 */
const secureBackend = async (t, home, root, api) => {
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
  const trust = getCACertificates('default');
  setDefaultCACertificates([...trust, credentials[1].toString()]);
  t.after(() => setDefaultCACertificates(trust));
  const serveGit = backend(root);
  return httpsServer(
    { key: credentials[0], cert: credentials[1] },
    (req, res) => {
      const path = req.url ?? '';
      if (path.startsWith('/api/') || path.startsWith('/forge/api/')) {
        if (api) {
          return api(req, res);
        }
        assert.equal(req.headers.authorization, 'Bearer secret');
        if (path === '/api/graphql') {
          return res.end(
            JSON.stringify({
              data: {
                repository: {
                  branchProtectionRules: {
                    nodes: [],
                    pageInfo: { hasNextPage: false },
                  },
                },
              },
            })
          );
        }
        assert.match(
          path,
          /^\/api\/v3\/repos\/acme\/demo\/rules\/branches\/vespiary%2Fj_/
        );
        return res.end('[]');
      }
      return serveGit(req, res);
    }
  );
};

/**
 * Select the native delivery API fixture.
 * @param {string} root - Repository directory
 * @param {boolean} [gitea] - Use the Gitea API
 * @returns {import('node:http').RequestListener|undefined} API override
 */
const publicationApi = (root, gitea) => {
  if (!gitea) {
    return undefined;
  }
  return async (req, res) => {
    try {
      await giteaApi(root, req, res);
    } catch (error) {
      res.destroy(/** @type {Error} */ (error));
    }
  };
};

for (const { automatic, account, blocked, gitea } of [
  { automatic: true, account: false },
  { automatic: false, account: false },
  { automatic: true, account: true },
  { automatic: false, account: true },
  { automatic: true, account: true, blocked: true },
  { automatic: true, account: true, gitea: true },
]) {
  const path = automatic ? 'automatic' : 'manual';

  const credential = gitea ? 'Gitea pull delivery' : 'HTTPS account';
  const auth = account ? credential : 'global helper without includes';
  it(`${account && !blocked ? 'authenticates' : 'refuses unverified'} ${path} push with ${auth}`, async t => {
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
      server = await secureBackend(
        t,
        h.paths.home,
        root,
        publicationApi(root, gitea)
      );
    } else {
      server = createServer(backend(root));
    }
    const host = await listen(t, server);
    if (account) {
      if (!blocked) {
        await h.services.settings.update(
          'security',
          { gitHostAllowList: ['127.0.0.1'] },
          { by: 'test' }
        );
      }
      await h.services.git.createAccount(
        {
          label: 'demo',
          host,
          hostType: gitea ? 'gitea' : 'github',
          method: 'token',
          username: 'demo',
          secret: 'secret',
          isDefault: true,
        },
        gitea
          ? {
              auth: 'pat',
              baseUrl: `https://${host}`,
              selection: { code: 'write', pulls: 'write' },
              inspection: {
                login: 'demo',
                scopes: ['write:repository', 'write:issue'],
                grants: [],
                expiresAt: null,
                verifiedAt: Date.now(),
                repositories: 1,
                organizations: 0,
              },
              needs: {},
              requestedAt: null,
            }
          : undefined
      );
      if (gitea) {
        await h.services.settings.update(
          'gitPolicy',
          {
            delivery: 'pull-request',
            pullRequest: { base: 'main' },
          },
          { by: 'test' }
        );
      }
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
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    if (!account || blocked) {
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
    if (gitea) {
      assert.deepEqual(result.metadata.pullRequest, {
        number: 42,
        state: 'open',
      });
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

it('uses the enterprise allow-list for the automatic push probe after an API endpoint upgrade', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const paths = /** @type {string[]} */ ([]);
  const server = await secureBackend(
    t,
    h.paths.home,
    h.paths.home,
    (req, res) => {
      paths.push(req.url ?? '');
      res.writeHead(403).end('{}');
    }
  );
  const host = await listen(t, server);
  const { git: accounts, projects, settings } = h.services;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const account = await accounts.createAccount({
    label: 'legacy-app',
    host,
    hostType: 'github',
    apiUrl: `http://${host}/forge/api/v3`,
    method: 'github-app',
    appId: '4',
    secret: privateKey,
  });
  const input = {
    sourceKind: /** @type {const} */ ('git'),
    source: `https://${host}/forge/acme/demo.git`,
  };
  const existing = await projects.create({ ...input, name: 'legacy' });
  await accounts.setMapping(existing.id, { accountId: account.id });
  const passed = {
    check: {
      status: /** @type {const} */ ('ok'),
      at: h.ctx.clock.now(),
      detail: 'installed',
      scopes: ['contents:write'],
    },
  };
  await accounts.recordAccountCheck(account.id, passed);
  const probe = { ...input, autoPush: account.id };
  await projects.create({ ...probe, name: 'http-api' });
  assert.deepEqual(paths, []);
  await accounts.updateAccount(account.id, {
    apiUrl: `https://${host}/forge/api/v3`,
    secret: privateKey,
  });
  await accounts.recordAccountCheck(account.id, passed);
  await projects.create({ ...probe, name: 'private-api' });
  assert.deepEqual(paths, []);
  await settings.update(
    'security',
    { gitHostAllowList: ['127.0.0.1'] },
    { by: 'test' }
  );
  await projects.create({ ...probe, name: 'allowed-api' });
  assert.deepEqual(paths, ['/forge/api/v3/repos/acme/demo/installation']);
  const mapping = await accounts.getMapping(existing.id);
  assert.equal(mapping?.accountId, account.id);
});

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

/** @typedef {(req:import('node:http').IncomingMessage,res:import('node:http').ServerResponse,serve:Function) => void} Fault */
/** @typedef {{fault?:Fault,expiresAt?:number}} Breakage */

/**
 * Finish a job on a Git host that starts to fail while its agent works.
 * @param {import('node:test').TestContext} t - Cleanup scope
 * @param {Breakage} breakage - What stops working
 */
const brokenRun = async (t, { fault, expiresAt }) => {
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
  const server = await secureBackend(t, h.paths.home, root);
  const [serve] = server.listeners('request');
  let broken = false;
  server.removeAllListeners('request');
  server.on('request', (req, res) =>
    broken && fault ? fault(req, res, serve) : serve(req, res)
  );
  const host = await listen(t, server);
  const { git: accounts, projects, queue, reviews, settings } = h.services;
  await settings.update('security', { gitHostAllowList: ['127.0.0.1'] });
  const account = await accounts.createAccount({
    label: 'demo',
    host,
    hostType: 'github',
    method: 'token',
    username: 'demo',
    secret: 'secret',
    isDefault: true,
  });
  await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `https://${host}/acme/demo.git`,
    pushBranches: true,
    setupCommand: 'echo edit > edit.txt',
  });
  const { id } = await queue.enqueue(
    { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
    { by: 'test' }
  );
  const pause = join(h.paths.home, 'pause');
  const pid = join(h.paths.home, 'pid');
  await writeFile(pause, '');
  await h.agentEnv({ FAKE_AGENT_PAUSE_FILE: pause, FAKE_AGENT_PIDFILE: pid });
  await executor.start();
  await waitUntil(() => pathExists(pid));
  broken = true;
  await accounts.updateAccount(account.id, { expiresAt });
  await rm(pause);
  const done = await waitForState(h.services, id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
  assert.equal(done.metadata.pushed, false);
  return {
    done,
    /** Push what the daemon would push now, five minutes after the last time. */
    async recover() {
      h.clock.advance(5 * 60_000);
      await reviews.recoverPushes(h.nodeId, job =>
        pushJob({ ...h.ctx, env }, job)
      );
      await reviews.tick();
      return h.services.jobs.get(id);
    },
    async repair() {
      broken = false;
      await accounts.updateAccount(account.id, {
        secret: 'secret',
        expiresAt: null,
      });
    },
    tip: () => git(root, ['rev-parse', `vespiary/${id}`]),
  };
};

/** @param {import('node:http').ServerResponse} res - Refused login */
const unauthorized = res =>
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();

for (const [name, breakage] of /** @type {[string,Breakage][]} */ ([
  ['login that expired', { expiresAt: 1 }],
  ['revoked login', { fault: (_req, res) => unauthorized(res) }],
  [
    'revoked login of a public repository',
    {
      fault(req, res, serve) {
        if (/^\/api\/|git-receive-pack/.test(req.url ?? '')) {
          return unauthorized(res);
        }
        const login = Buffer.from('demo:secret').toString('base64');
        req.headers.authorization = `Basic ${login}`;
        serve(req, res);
      },
    },
  ],
  ['host that was down', { fault: req => req.socket.destroy() }],
])) {
  it(`pushes by itself once a ${name} works again`, async t => {
    const run = await brokenRun(t, breakage);
    const saved = /saved on node .*login stopped working/;
    assert.match(run.done.pushError ?? '', saved);
    for (let round = 1; round <= 4; round++) {
      const waiting = await run.recover();
      assert.equal(waiting.autopilot?.status, 'pending');
      assert.equal(waiting.metadata.pushed, false);
      assert.match(waiting.pushError ?? '', saved);
    }
    await run.repair();
    const sent = await run.recover();
    assert.equal(sent.metadata.pushed, true, sent.pushError ?? '');
    assert.equal(sent.pushError, null);
    assert.equal(run.tip(), run.done.metadata.commit);
  });
}

for (const [access, refused] of /** @type {const} */ ([
  ['read but not write', 'git-receive-pack'],
  ['not even read', '/acme/demo.git/'],
])) {
  it(`asks the owner when the login may ${access}`, async t => {
    const run = await brokenRun(t, {
      fault(req, res, serve) {
        if (!req.url?.includes(refused)) {
          return serve(req, res);
        }
        res
          .writeHead(403, { 'Content-Type': 'text/plain' })
          .end('Permission to acme/demo.git denied to demo.');
      },
    });
    assert.match(run.done.pushError ?? '', /denied to demo\./);
    await run.recover();
    await run.recover();
    const stuck = await run.recover();
    assert.equal(stuck.autopilot?.status, 'stuck');
    assert.match(
      stuck.pushError ?? '',
      /permission denied: Permission to acme\/demo\.git denied to demo\.$/
    );
  });
}
