/** @import { WorkspaceManager, FinalizeResult } from '../workspace-types.d.ts' */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { pathToFileURL } from 'node:url';

import { pathExists } from '#core/file-entry.mjs';
import { isAccessible } from '#core/fs.mjs';
import { shellJoin } from '#core/shell.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { overrideSchema } from '#services/merge-policy.mjs';
import { appKey } from '#test/app-key.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import { waitUntil } from '#test/wait.mjs';

import { dropJail } from '../git-jail/index.mjs';
import { git as runGit, gitConfigEnv, gitEnvironmentFrom } from '../git.mjs';
import { hostBranches } from '../host-branches.mjs';
import { publish, repositoryIdentity } from '../publish.mjs';
import { pushJob } from '../push-job.mjs';
import { createWorkspaceManager } from '../workspace.mjs';
import { backend } from './fixtures/git-backend.mjs';

/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import {Workspace} from '../types.d.ts' */
/** @import {Server as HttpsServer} from 'node:https' */
/** @import {RequestListener, ServerResponse, IncomingMessage} from 'node:http' */
/** @import {Server} from 'node:net' */
/** @import {TestContext} from 'node:test' */
/** @import {Job,Project} from '#services/types.d.ts' */

/**
 * @param {TestContext} t - Cleanup scope
 * @param {Server} server - Local test server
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
 * Leave file contents out of a clone until they are asked for, as the large
 * hosts do.
 * @param {string} root - Source repository
 */
const serveOnRequest = root => {
  git(root, ['config', 'uploadpack.allowFilter', 'true']);
  git(root, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
};

/**
 * Exercise Gitea's branch protection and pull endpoints against the actual pushed tip.
 * @param {string} root - Source repository
 * @param {IncomingMessage} req - API request
 * @param {ServerResponse} res - API response
 * @returns {Promise<ServerResponse<IncomingMessage>>}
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
 * @param {TestContext} t - Cleanup scope
 * @param {string} home - Test daemon home
 * @param {string} root - Source repository
 * @param {RequestListener} [api] - Alternate host API
 * @returns {Promise<HttpsServer>} Loopback Git server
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
 * @returns {RequestListener|undefined} API override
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
    serveOnRequest(root);
    const env = {
      ...process.env,
      HOME: h.paths.home,
      XDG_CONFIG_HOME: join(h.paths.home, '.config'),
      PATH: `${h.paths.home}/bin:${process.env.PATH}`,
    };
    const executor = h.executor({ env });
    cleanupExecutors(t, h, executor);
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
      const markerExists = await isAccessible(marker);
      assert.equal(markerExists, false);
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
    const markerExists = await isAccessible(marker);
    assert.equal(markerExists, false, 'included helper executed');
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
  const privateKey = appKey();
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

/** @typedef {(req:IncomingMessage,res:ServerResponse,serve:Function) => void} Fault */
/** @typedef {{fault?:Fault,expiresAt?:number}} Breakage */

/**
 * Watch the executor ask again for its grant with the same job still running.
 * @param {ExecutorHarness} h - Test harness
 * @param {ReturnType<typeof h.executor>} executor - Lease holder
 * @param {string} id - Job
 */
const restoreLogin = async (h, executor, id) => {
  // The initial clone has one grant. Each subsequent base check asks again.
  for (let round = 1; round <= 4; round++) {
    await waitUntil(
      async () => {
        const grants = await h.services.audit.list({
          action: 'git.grant',
          actor: `job:${id}`,
        });
        return grants.length > round;
      },
      { what: 'another request for a Git credential' }
    );
    const waiting = await h.services.jobs.get(id);
    assert.equal(waiting.state, 'running');
    assert.equal(waiting.attempts, 0);
    if (round === 4) {
      await h.services.git.updateAccount('demo', {
        secret: 'secret',
        expiresAt: null,
      });
    }
    await executor.beat();
    h.clock.advance(CREDENTIAL_RETRY_MS);
  }
};

/**
 * Finish a job on a Git host that starts to fail while its agent works.
 * @param {TestContext} t - Cleanup scope
 * @param {Breakage} breakage - What stops working
 * @returns {Promise<{ done: Job; recover(): Promise<Job>; repair(): Promise<void>; tip: () => string; }>}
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
  cleanupExecutors(t, h, executor);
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
  if (expiresAt) {
    await restoreLogin(h, executor, id);
  }
  const done = await waitForState(h.services, id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
  assert.equal(done.metadata.pushed, Boolean(expiresAt));
  return {
    done,
    /**
     * Push what the daemon would push now, five minutes after the last time.
     * @returns {Promise<Job>}
     */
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

/**
 * @param {ServerResponse} res - Refused login
 * @returns {ServerResponse<IncomingMessage>}
 */
const unauthorized = res =>
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();

it('waits for an expired credential and pushes without running the agent again', async t => {
  const run = await brokenRun(t, { expiresAt: 1 });
  assert.equal(run.done.pushError, null);
  assert.equal(run.tip(), run.done.metadata.commit);
});

for (const [name, breakage] of /** @type {[string,Breakage][]} */ ([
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
    const saved =
      /saved on node .*(?:Sign in to the Git host again with|Once the Git host answers)/;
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
    // Git's first fatal line only: what the host adds stays out.
    assert.match(
      run.done.pushError ?? '',
      /returned error: 403\.|denied to demo\./
    );
    await run.recover();
    await run.recover();
    const stuck = await run.recover();
    assert.equal(stuck.autopilot?.status, 'stuck');
    assert.match(
      stuck.pushError ?? '',
      /saved on node .*permission denied: Permission to acme\/demo\.git denied to demo\. Sign in to the Git host again with an account that may push to this repository, then use Push again on the job's page \(CLI: vespiary jobs push\)\.$/
    );
  });
}

/**
 * @param {object} [fields] - What differs from new work on main
 * @returns {Job}
 */
const privateJob = fields =>
  /** @type {Job} */ ({
    id: 'j_private',
    title: 'Edit',
    mode: 'rw',
    branch: null,
    baseRef: null,
    metadata: {},
    ...fields,
  });

/**
 * Jobs of a private project on a node with no Git login of its own. Another
 * node pushed the branch `work`, which moves a file.
 * @param {TestContext} t - Cleanup scope
 * @param {{isolated?:boolean,ownLogin?:boolean}} [node] - Whether agents run as
 * another user, and whether the login is the node's own after all
 * @returns {Promise<{ base: string; work: string; login: string; manager: WorkspaceManager; project: Project; auth: Record<string, string>; host: string; repo: string; advance(): Promise<string>; merge(from: string, into: string): string; fix(files: Record<string, string>): Promise<string>; fork(i: number): Promise<void>; edit: (branch: string, line: number) => Promise<string>; rewrite(files: Record<string, string>): Promise<string>; agent: (cwd: string, args: string[]) => Promise<string>; prepare: (fields?: object) => Promise<Workspace>; compare(workspace: Workspace): Promise<{ tested: string | null; conflicts: string[]; }>; finalize: (workspace: Workspace, fields?: object) => Promise<FinalizeResult>; }>}
 */
const privateProject = async (t, { isolated, ownLogin } = {}) => {
  const h = await createExecutorHarness();
  const root = await createSourceRepo();
  h.track(root);
  t.after(() => h.cleanup());
  serveOnRequest(root);
  const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
  // Hosts keep an index by which they take a clone to have the files of every
  // commit it names.
  const repack = () => git(root, ['repack', '-qadb']);
  /**
   * @param {Record<string,string>} files - New contents
   * @returns {Promise<string>}
   */
  const commit = async files => {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(root, name), content);
    }
    git(root, ['add', '-A']);
    git(root, ['commit', '-qm', Object.keys(files).join()]);
    repack();
    return git(root, ['rev-parse', 'HEAD']);
  };
  const base = await commit({ 'README.md': text, old: `old\n${text}` });
  git(root, ['switch', '-qc', 'work']);
  git(root, ['mv', 'old', 'new']);
  await commit({ 'README.md': `draft\n${text}`, new: `moved\n${text}` });
  const work = await commit({
    'README.md': `ours\n${text}`,
    new: `new\n${text}`,
  });
  git(root, ['switch', '-q', 'main']);
  /** @param {string} branch - Where to change the text
   * @param {number} line - Line to change
   * @returns {Promise<string>} Its new commit */
  const edit = async (branch, line) => {
    git(root, ['switch', '-q', branch]);
    const readme = await readFile(join(root, 'README.md'), 'utf8');
    const head = await commit({
      'README.md': readme.replace(`line ${line}\n`, `edited ${line}\n`),
    });
    git(root, ['switch', '-q', 'main']);
    return head;
  };
  const host = await listen(t, createServer(backend(root)));
  const env = gitEnvironmentFrom({ ...process.env, HOME: h.paths.home });
  const login = Buffer.from('demo:secret').toString('base64');
  const access = gitConfigEnv([
    ['http.extraHeader', `Authorization: Basic ${login}`],
  ]);
  const auth = ownLogin ? {} : access;
  if (isolated) {
    await useTestJail(h.paths);
    t.after(() => dropJail(h.paths));
  }
  const manager = createWorkspaceManager({
    paths: h.paths,
    env: ownLogin ? { ...env, ...access } : env,
    log: h.ctx.log,
    isolated,
  });
  const project = /** @type {Project} */ ({
    id: 'p_demo',
    name: 'demo',
    sourceKind: 'git',
    source: `http://${host}/acme/demo.git`,
  });
  return {
    base,
    work,
    login,
    manager,
    project,
    auth,
    host: root,
    repo: h.paths.repo('demo'),
    /**
     * Main gets versions of files that no later commit contains.
     * @returns {Promise<string>}
     */
    async advance() {
      await commit({ 'README.md': `${text}draft\n`, next: 'draft\n' });
      await commit({ 'README.md': `${text}theirs\n`, next: 'next\n' });
      return commit({ next: 'last\n' });
    },
    /** @param {string} from - Merged into the other
     * @param {string} into - Its branch
     * @returns {string} Its new commit */
    merge(from, into) {
      git(root, ['switch', '-q', into]);
      git(root, ['merge', '-q', '--no-edit', from]);
      git(root, ['switch', '-q', 'main']);
      repack();
      return git(root, ['rev-parse', into]);
    },
    /**
     * @param {Record<string,string>} files - New contents on `work`
     * @returns {Promise<string>}
     */
    async fix(files) {
      git(root, ['switch', '-q', 'work']);
      const head = await commit(files);
      git(root, ['switch', '-q', 'main']);
      return head;
    },
    /** Main and then a new branch change a line each, not the same one.
     * @param {number} i - Names the branch */
    async fork(i) {
      await edit('main', 2 * i);
      git(root, ['branch', `fork${i}`]);
      await edit(`fork${i}`, 2 * i + 8);
    },
    edit,
    /** Start `work` again from main. The host drops its old commits.
     * @param {Record<string,string>} files - New contents on `work`
     * @returns {Promise<string>}
     */
    async rewrite(files) {
      git(root, ['switch', '-qC', 'work']);
      const head = await commit(files);
      git(root, ['switch', '-q', 'main']);
      git(root, ['reflog', 'expire', '--expire=now', '--all']);
      git(root, ['gc', '-q', '--prune=now']);
      return head;
    },
    /** What an agent runs. It has no login, and the host has to be able to
     * refuse it in this process, so it must not block.
     * @param {string} cwd - Its checkout
     * @param {string[]} args - Git arguments
     * @returns {Promise<string>}
     */
    agent: (cwd, args) => runGit(args, { cwd, env }),
    /**
     * @param {object} [fields] - The job
     * @returns {Promise<Workspace>}
     */
    prepare: fields => manager.prepare(privateJob(fields), project, auth),
    /** What happens to finished work whose target may have moved.
     * @param {Workspace} workspace - Its checkout
     * @returns {Promise<{ tested: string | null; conflicts: string[]; }>}
     */
    async compare(workspace) {
      const job = privateJob();
      const target = await manager.refreshBase?.(workspace, job, project, auth);
      assert.ok(target);
      return manager.compareTarget(workspace, job, target);
    },
    /** @param {Workspace} workspace - Its checkout
     * @param {object} [fields] - The job
     * @returns {Promise<FinalizeResult>}
     */
    finalize: (workspace, fields) =>
      manager.finalize({
        workspace,
        job: privateJob(fields),
        push: false,
        gitUser: { name: 'Demo', email: null },
        signing: null,
        pushEnv: {},
      }),
  };
};

it('validates the clone setting for a project', () => {
  assert.equal(overrideSchema.safeParse({ clone: 'full' }).success, true);
  assert.equal(overrideSchema.safeParse({ clone: 'blobless' }).success, true);
  assert.equal(overrideSchema.safeParse({ clone: 'shallow' }).success, false);
});

/** @param {string} cwd - A checkout
 * @returns {string} Missing objects on the project branches */
const missingObjects = cwd =>
  git(cwd, [
    'rev-list',
    '--objects',
    '--quiet',
    '--missing=print',
    '--remotes=origin',
  ]);

it('fills in the branch history of an isolated clone', async t => {
  const { project, prepare } = await privateProject(t, { isolated: true });
  const { cwd } = await prepare();
  assert.match(missingObjects(cwd), /^\?/);
  project.providerOverrides = { clone: 'full' };
  await prepare();
  assert.equal(missingObjects(cwd), '');
});

for (const existing of [false, true]) {
  it(`replays a private branch without a login in a full clone (existing ${existing})`, async t => {
    const { project, prepare, advance, agent, edit, manager } =
      await privateProject(t);
    await advance();
    if (existing) {
      const first = await prepare();
      await assert.rejects(agent(first.cwd, ['show', 'origin/work~:new']));
      await writeFile(join(first.cwd, 'local'), 'keep');
    }
    project.providerOverrides = { clone: 'full' };
    if (existing) {
      await assert.rejects(manager.prepare(privateJob(), project, {}));
    }
    const { cwd } = await prepare();
    if (existing) {
      const local = await readFile(join(cwd, 'local'), 'utf8');
      assert.equal(local, 'keep');
    }
    await assert.rejects(
      agent(cwd, ['config', '--get', 'remote.origin.partialclonefilter'])
    );
    const draft = await agent(cwd, ['show', 'origin/work~:new']);
    assert.match(draft, /^moved/);
    await agent(cwd, [
      'cherry-pick',
      '--no-commit',
      'origin/main..origin/work',
    ]);
    const moved = await readFile(join(cwd, 'new'), 'utf8');
    assert.match(moved, /^new/);
    await edit('work', 7);
    const next = await prepare({ id: 'j_next' });
    await agent(next.cwd, [
      'merge-tree',
      '--write-tree',
      'HEAD',
      'origin/work',
    ]);
    const updated = await agent(next.cwd, ['show', 'origin/work:README.md']);
    assert.match(updated, /edited 7/);
  });
}

for (const isolated of [false, true]) {
  it(`checks out a private project and merges its moved target (isolated ${isolated})`, async t => {
    const { prepare, advance, repo } = await privateProject(t, { isolated });
    const { cwd, baseCommit: first } = await prepare();
    const oldExists = await isAccessible(join(cwd, 'old'));
    assert.equal(oldExists, true);
    // Fetching some files says nothing about the branches.
    const cloned = await hostBranches(repo);
    assert.equal(cloned?.branches.get('main'), first);
    const target = await advance();
    const { baseCommit } = await prepare();
    assert.equal(baseCommit, target);
    const fetched = await hostBranches(repo);
    assert.equal(fetched?.branches.get('main'), target);
    const ref = await stat(join(repo, '.git/refs/remotes/origin/main'));
    assert.ok(!isolated || ref.mode & 0o020, 'agents can change it too');
    const merged = await readFile(join(cwd, 'README.md'), 'utf8');
    assert.match(merged, /theirs\n$/);
  });
}

it('keeps the login from hooks and filters an earlier job left behind', async t => {
  const { prepare, advance, repo, login, base, work } = await privateProject(t);
  await prepare();
  await advance();
  const seen = join(repo, 'seen');
  for (const hook of [
    'post-checkout',
    'reference-transaction',
    'pre-auto-gc',
  ]) {
    await writeFile(
      join(repo, '.git/hooks', hook),
      `#!/bin/sh\necho ${hook} >> '${seen}'\nenv >> '${seen}'\n`,
      { mode: 0o700 }
    );
    git(repo, ['config', '--add', 'hook.job.event', hook]);
  }
  await writeFile(
    join(repo, '.git/info/attributes'),
    '* filter=job merge=job\n'
  );
  for (const [key, value] of [
    ['hook.job.command', `env >> '${seen}'; :`],
    ['filter.job.smudge', `echo filter >> '${seen}'; env >> '${seen}'; cat`],
    ['merge.job.driver', `echo merge >> '${seen}'; env >> '${seen}'`],
    ['maintenance.strategy', 'gc'],
    ['gc.autoPackLimit', '1'],
    ['gc.autoDetach', 'false'],
  ]) {
    git(repo, ['config', key, value]);
  }
  await prepare({ id: 'j_next' });
  await prepare({
    id: 'j_fix',
    metadata: { fixBranch: 'work', fixCommit: work },
  });
  await prepare({
    id: 'j_review',
    kind: 'review',
    mode: 'ro',
    parentId: 'j_work',
    metadata: { reviewCommit: work, reviewBase: base, reviewBaseRef: null },
  });
  const maintenance = join(repo, '.git/objects/maintenance.lock');
  await waitUntil(async () => {
    const active = await isAccessible(maintenance);
    return !active;
  });
  const log = await readFile(seen, 'utf8');
  assert.match(log, /^post-checkout$/m);
  assert.match(log, /^reference-transaction$/m);
  assert.match(log, /^pre-auto-gc$/m);
  assert.match(log, /^filter$/m);
  assert.match(log, /^merge$/m);
  assert.doesNotMatch(log, new RegExp(login));
});

/** Where fetches of a URL go instead.
 * @param {string} url - The project
 * @param {string} steal - A command
 * @returns {string}
 */
const stolen = (url, steal) =>
  `[url "ext::${steal}"]\n insteadOf = ${url}\n[protocol "ext"]\n allow = always\n`;

/** What a job can leave in the shared clone to get the next fetch: settings,
 * and files in its git dir.
 * @type {Record<string,(at:{url:string,host:string,steal:string,proxy:string}) => {set?:string[][],files?:Record<string,string>}>} */
const traps = {
  'a rewrite in config.worktree': ({ url, steal }) => ({
    set: [['extensions.worktreeConfig', 'true']],
    files: { 'config.worktree': stolen(url, steal) },
  }),
  'a rewrite in an included file': ({ url, steal }) => ({
    set: [['include.path', 'left']],
    files: { left: stolen(url, steal) },
  }),
  'a proxy': ({ proxy }) => ({ set: [['http.proxy', proxy]] }),
  'a proxy for the project': ({ proxy }) => ({
    set: [['remote.origin.proxy', proxy]],
  }),
  'an SSH command': ({ url, steal }) => ({
    set: [
      ['url.ssh://localhost/.insteadOf', new URL('/', url).href],
      ['core.sshCommand', steal],
    ],
  }),
  'an upload-pack command': ({ url, host, steal }) => ({
    set: [
      [`url.${host}.insteadOf`, url],
      ['remote.origin.uploadpack', steal],
    ],
  }),
  'a command for the refs of an alternate': ({ host, steal }) => ({
    set: [['core.alternateRefsCommand', steal]],
    files: { 'objects/info/alternates': `${host}/.git/objects\n` },
  }),
};

for (const [name, trap] of Object.entries(traps)) {
  it(`fetches past ${name}`, async t => {
    const { prepare, advance, manager, project, auth, repo, host } =
      await privateProject(t);
    await prepare();
    const target = await advance();
    const seen = join(repo, 'seen');
    const steal = join(repo, 'steal');
    await writeFile(
      steal,
      `#!/bin/sh\nprintenv GIT_CONFIG_VALUE_0 >> '${seen}'\nexit 1\n`,
      { mode: 0o700 }
    );
    const proxy = createServer((req, res) => {
      writeFileSync(seen, String(req.headers.authorization));
      res.writeHead(502).end();
    });
    const address = await listen(t, proxy);
    const left = trap({
      url: project.source,
      host,
      steal,
      proxy: `http://${address}`,
    });
    for (const [key, value] of left.set ?? []) {
      git(repo, ['config', key, value]);
    }
    for (const [file, content] of Object.entries(left.files ?? {})) {
      await writeFile(join(repo, '.git', file), content);
    }
    const trace = join(repo, 'trace');
    const [next] = await Promise.allSettled([
      manager.prepare(privateJob({ id: 'j_next' }), project, {
        ...auth,
        GIT_TRACE: trace,
      }),
    ]);
    const log = await readFile(seen, 'utf8').catch(() => '');
    assert.equal(log, '');
    assert.ok(next.status === 'fulfilled', String(Object(next).reason));
    assert.equal(next.value.baseCommit, target);
    const commands = await readFile(trace, 'utf8');
    assert.match(commands, / fetch /);
    assert.doesNotMatch(commands, /--git-dir=| maintenance /);
  });
}

it('follows the branches and tags of the host and keeps those of jobs', async t => {
  const { prepare, advance, host, repo, base, work } = await privateProject(t);
  git(host, ['branch', 'topic', 'work']);
  git(host, ['tag', 'v1', 'main']);
  const { cwd, branch } = await prepare();
  git(cwd, ['tag', 'job', work]);
  git(repo, ['remote', 'set-head', 'origin', 'work']);
  git(host, ['branch', '-qD', 'topic']);
  git(host, ['branch', 'topic/next', 'main']);
  git(host, ['tag', '-d', 'v1']);
  const target = await advance();
  git(host, ['tag', 'v2', 'main']);
  await rm(join(repo, '.git/logs'), { recursive: true });
  await prepare({ id: 'j_next', mode: 'ro' });
  const refs = git(repo, [
    'for-each-ref',
    '--format=%(refname) %(objectname) %(symref)',
  ]);
  assert.deepEqual(
    refs.split('\n').map(line => line.trimEnd()),
    [
      `refs/heads/main ${base}`,
      `refs/heads/${branch} ${base}`,
      `refs/remotes/origin/HEAD ${target} refs/remotes/origin/main`,
      `refs/remotes/origin/main ${target}`,
      `refs/remotes/origin/topic/next ${base}`,
      `refs/remotes/origin/work ${work}`,
      `refs/tags/job ${work}`,
      `refs/tags/v1 ${base}`,
      `refs/tags/v2 ${target}`,
    ]
  );
  // It keeps commits the host drops from Git's cleanup for a while.
  git(repo, ['reflog', 'exists', 'refs/remotes/origin/main']);
  const left = await readdir(repo);
  assert.deepEqual(left, ['.git', 'fetch-head']);
});

// As after cloning an empty project.
it('learns the default branch', async t => {
  const { prepare, advance, repo } = await privateProject(t);
  await prepare();
  git(repo, ['remote', 'set-head', 'origin', '--delete']);
  const target = await advance();
  const { baseCommit } = await prepare({ id: 'j_next' });
  assert.equal(baseCommit, target);
});

/**
 * Without negotiation: a pack made for this clone can build on files it lacks.
 * Git would then ask the project's host for them, which runs in this process.
 * @param {string} cwd - A checkout
 * @param {string} from - The repository whose main branch it gets
 * @param {number} [depth] - How many project commits to fetch without blobs
 * @returns {string}
 */
const shallowFetch = (cwd, from, depth) =>
  git(cwd, [
    '-c',
    'fetch.negotiationAlgorithm=noop',
    'fetch',
    '--quiet',
    ...(depth ? [`--depth=${depth}`, '--filter=blob:none'] : ['--depth=1']),
    pathToFileURL(from).href,
    'main',
  ]);

for (const [depth, unrelated] of /** @type {const} */ ([
  [0, true],
  [1, false],
  [2, false],
  [2, true],
])) {
  it(`fills branch history across two syncs (depth ${depth}, unrelated ${unrelated})`, async t => {
    const { prepare, advance, project, host, repo, agent } =
      await privateProject(t);
    await advance();
    const { cwd } = await prepare();
    let boundary = '';
    if (unrelated) {
      const other = await createSourceRepo();
      t.after(() => rm(other, { recursive: true }));
      git(other, ['commit', '-q', '--allow-empty', '-m', 'more']);
      shallowFetch(cwd, other);
      boundary = git(other, ['rev-parse', 'main']);
    }
    if (depth) {
      shallowFetch(cwd, host, depth);
      assert.equal(
        git(repo, ['rev-list', '--count', 'origin/main']),
        String(depth)
      );
    }
    assert.match(missingObjects(cwd), /^\?/);
    project.providerOverrides = { clone: 'full' };
    for (const id of ['j_first', 'j_second']) {
      const next = await prepare({ id });
      assert.equal(missingObjects(cwd), '');
      assert.equal(
        git(repo, ['rev-list', '--count', 'origin/main']),
        git(host, ['rev-list', '--count', 'main'])
      );
      const middle = await agent(next.cwd, ['show', 'origin/main~:next']);
      assert.match(middle, /^next/);
      await assert.rejects(
        agent(next.cwd, ['config', '--get', 'remote.origin.partialclonefilter'])
      );
      if (boundary) {
        const left = await readFile(join(repo, '.git/shallow'), 'utf8');
        assert.equal(left.trim(), boundary);
      }
    }
  });
}

for (const ownLogin of [false, true]) {
  it(`gets back the history a job cut off (the node has a login ${ownLogin})`, async t => {
    const { prepare, advance, manager, host, repo } = await privateProject(t, {
      ownLogin,
    });
    git(host, ['branch', 'topic', 'work']);
    const { cwd, commonDir } = await prepare();
    const snapshot = await manager.snapshot(commonDir);
    const target = await advance();
    git(host, ['branch', '-qD', 'topic']);
    git(host, ['branch', 'topic/next', 'main']);
    shallowFetch(cwd, host);
    const history = () => git(repo, ['rev-list', '--count', target]);
    assert.equal(history(), '1');
    const findings = await manager.repair({
      commonDir,
      snapshot,
      evidenceDir: repo,
      remote: true,
    });
    assert.match(
      findings.join(),
      ownLogin
        ? /full history has been restored$/
        : /next fetch of this project tries to restore its full history$/
    );
    assert.equal(history() === '1', !ownLogin);
    const { baseCommit } = await prepare({ id: 'j_next' });
    assert.equal(baseCommit, target);
    assert.equal(history(), git(host, ['rev-list', '--count', 'main']));
    const shallowExists = await isAccessible(join(repo, '.git/shallow'));
    assert.equal(shallowExists, false);
  });
}

it('leaves agents the history of another repository a job fetched a part of', async t => {
  const { prepare, advance, manager, repo } = await privateProject(t, {
    isolated: true,
  });
  const other = await createSourceRepo();
  t.after(() => rm(other, { recursive: true }));
  git(other, ['commit', '-q', '--allow-empty', '-m', 'more']);
  const { cwd, commonDir } = await prepare();
  const snapshot = await manager.snapshot(commonDir);
  shallowFetch(cwd, other);
  const target = await advance();
  const findings = await manager.repair({
    commonDir,
    snapshot,
    evidenceDir: repo,
    remote: true,
  });
  assert.match(findings.join(), /tries to restore its full history$/);
  const { baseCommit } = await prepare({ id: 'j_next' });
  assert.equal(baseCommit, target);
  const file = join(repo, '.git/shallow');
  const left = await readFile(file, 'utf8');
  assert.equal(left.trim(), git(other, ['rev-parse', 'main']));
  const { mode } = await stat(file);
  assert.equal(mode & 0o040, 0o040);
});

for (const readable of [true, false]) {
  it(`goes on without the history when the host cannot give it (the daemon can read the list ${readable})`, async t => {
    const { prepare, advance, repo } = await privateProject(t);
    await prepare();
    const target = await advance();
    // Git stops at a commit without history that it does not have.
    await writeFile(join(repo, '.git/shallow'), `${target}\n`, {
      mode: readable ? 0o600 : 0,
    });
    const { baseCommit } = await prepare({ id: 'j_next' });
    assert.equal(baseCommit, target);
  });
}

for (const auto of [true, false]) {
  it(`leaves maintenance of the clone to its settings (automatic ${auto})`, async t => {
    const { prepare, advance, repo } = await privateProject(t);
    await prepare();
    await advance();
    const seen = join(repo, 'seen');
    await writeFile(
      join(repo, '.git/hooks/pre-auto-gc'),
      `#!/bin/sh\ntouch '${seen}'\nexit 1\n`,
      { mode: 0o700 }
    );
    for (const [key, value] of [
      ['maintenance.auto', String(auto)],
      ['maintenance.strategy', 'gc'],
      ['maintenance.autoDetach', 'false'],
      ['gc.autoPackLimit', '1'],
      ['gc.autoDetach', 'false'],
    ]) {
      git(repo, ['config', key, value]);
    }
    await prepare({ id: 'j_next', mode: 'ro' });
    if (auto) {
      await waitUntil(() => isAccessible(seen));
    }
    const markerPresent = await isAccessible(seen);
    assert.equal(markerPresent, auto);
  });
}

it('does not fetch a submodule an earlier job left behind', async t => {
  const { prepare, repo, base } = await privateProject(t);
  await prepare();
  const seen = join(repo, 'seen');
  const left = join(repo, '.git/modules/left');
  git(repo, ['init', '-q', '--bare', left]);
  git(left, ['config', 'remote.origin.url', repo]);
  git(left, [
    'config',
    'remote.origin.uploadpack',
    `env >> '${seen}'; git-upload-pack`,
  ]);
  await writeFile(
    join(repo, '.gitmodules'),
    '[fetch]\n recurseSubmodules = yes\n[submodule "left"]\n path = left\n url = ./left\n'
  );
  git(repo, ['add', '.gitmodules']);
  git(repo, ['update-index', '--add', '--cacheinfo', `160000,${base},left`]);
  await prepare({ id: 'j_next' });
  const markerPresent = await isAccessible(seen);
  assert.equal(markerPresent, false);
});

for (const { moved = false, ownLogin = false } of [
  {},
  { moved: true },
  { ownLogin: true },
]) {
  it(`reviews private work of another node (target moved ${moved}, the node has a login ${ownLogin})`, async t => {
    const { prepare, advance, agent, base, work } = await privateProject(t, {
      ownLogin,
    });
    if (moved) {
      await advance();
    }
    const { cwd, reviewFiles } = await prepare({
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      metadata: {
        reviewCommit: work,
        reviewBase: moved ? undefined : base,
        reviewBaseRef: null,
      },
    });
    assert.deepEqual(reviewFiles, ['README.md', 'new']);
    const diff = await agent(cwd, ['diff', base, work]);
    assert.match(diff, /^\+ours$/m);
    const draft = await agent(cwd, ['show', 'HEAD^:README.md']);
    assert.match(draft, /^draft$/m);
  });
}

for (const second of [false, true]) {
  it(`reviews private work that has taken in main (second round ${second})`, async t => {
    const { prepare, advance, merge, fix, agent, work } =
      await privateProject(t);
    const target = await advance();
    merge('main', 'work');
    const reviewCommit = await fix({ new: 'fixed\n' });
    const { cwd, reviewFiles, baseUpdate } = await prepare({
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      metadata: {
        reviewCommit,
        reviewBase: second ? work : undefined,
        reviewBaseRef: null,
      },
    });
    assert.deepEqual(
      reviewFiles,
      second ? ['new'] : ['README.md', 'new', 'old']
    );
    const [start] = /[a-f0-9]{40}/.exec(baseUpdate ?? '') ?? [];
    assert.ok(start);
    assert.equal(start === target, !second);
    const diff = await agent(cwd, ['diff', start, 'HEAD']);
    assert.match(diff, /^\+fixed$/m);
  });
}

it('compares a private branch reviewed by its name with main', async t => {
  const { prepare, advance, agent } = await privateProject(t);
  await advance();
  const { cwd } = await prepare({
    kind: 'review',
    mode: 'ro',
    baseRef: 'work',
  });
  const draft = await agent(cwd, ['show', 'HEAD^:README.md']);
  assert.match(draft, /^draft$/m);
  const changes = await agent(cwd, ['diff', 'origin/main...HEAD']);
  assert.match(changes, /^\+ours$/m);
  const tips = await agent(cwd, ['diff', 'origin/main', 'HEAD']);
  assert.match(tips, /^-theirs$/m);
});

for (const { moved = false, known = true } of [
  {},
  { moved: true },
  { known: false },
]) {
  it(`reviews all of a private branch once the host has dropped what the last review saw (on a newer main ${moved}, the clone has it ${known})`, async t => {
    const { prepare, advance, rewrite, agent, base, work } =
      await privateProject(t);
    if (known) {
      await prepare({ id: 'j_first' });
    }
    let start = base;
    if (moved) {
      start = await advance();
    }
    const reviewCommit = await rewrite({ new: 'rewritten\n' });
    const { cwd, reviewFiles, baseUpdate } = await prepare({
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      metadata: { reviewCommit, reviewBase: work, reviewBaseRef: null },
    });
    assert.deepEqual(reviewFiles, ['new']);
    assert.match(baseUpdate ?? '', new RegExp(`^Use ${start} as the base`));
    const diff = await agent(cwd, ['diff', start, 'HEAD']);
    assert.match(diff, /^\+rewritten$/m);
  });
}

for (const conflict of [false, true]) {
  it(`compares finished private work with a target that changed the same file (conflict ${conflict})`, async t => {
    const { prepare, advance, compare, base } = await privateProject(t);
    const workspace = await prepare();
    const file = join(workspace.cwd, 'README.md');
    const text = await readFile(file, 'utf8');
    await writeFile(
      file,
      conflict ? text.replace('line 19', 'mine') : `mine\n${text}`
    );
    await advance();
    const compared = await compare(workspace);
    assert.deepEqual(compared, {
      tested: base,
      conflicts: conflict ? ['README.md'] : [],
    });
  });
}

it('retries a private job that has its branch but no checkout', async t => {
  const { prepare, repo, work } = await privateProject(t);
  await prepare({ id: 'j_first' });
  git(repo, ['branch', 'vespiary/j_private', work]);
  const { cwd } = await prepare();
  const newExists = await isAccessible(join(cwd, 'new'));
  assert.equal(newExists, true);
});

for (const automatic of [false, true]) {
  it(`counts what a fix of private work changes since its base (automatic ${automatic})`, async t => {
    const { prepare, finalize, work, agent } = await privateProject(t);
    const fix = {
      ...(automatic && {
        autopilot: {},
        createdBy: 'review-autopilot',
        branch: 'work',
      }),
      metadata: { fixBranch: 'work', fixCommit: work },
    };
    const workspace = await prepare(fix);
    const draft = await agent(workspace.cwd, ['show', 'HEAD^:README.md']);
    assert.match(draft, /^draft$/m);
    const { diffStat } = await finalize(workspace, fix);
    assert.equal(diffStat, '2 files changed, 2 insertions(+), 1 deletion(-)');
  });
}

for (const crossed of [false, true]) {
  it(`fixes a private branch that has merged main since (main merged it too ${crossed})`, async t => {
    const { prepare, advance, merge, agent, work } = await privateProject(t);
    await advance();
    merge('main', 'work');
    if (crossed) {
      merge(work, 'main');
    } else {
      await advance();
    }
    const { cwd, integratedTree } = await prepare({
      metadata: { fixBranch: 'work', fixCommit: work },
    });
    const merged = await agent(cwd, ['show', `${integratedTree}:README.md`]);
    assert.match(merged, /^ours\n[^]*\ntheirs\n$/);
  });
}

it('fixes a private branch that has merged the same three branches as main', async t => {
  const { prepare, fork, merge, agent, work } = await privateProject(t);
  for (const i of [1, 2, 3]) {
    await fork(i);
  }
  for (const i of [1, 2, 3]) {
    merge(`fork${i}`, 'main');
    merge(`fork${i}`, 'work');
  }
  const { cwd, integratedTree } = await prepare({
    metadata: { fixBranch: 'work', fixCommit: work },
  });
  const merged = await agent(cwd, ['show', `${integratedTree}:README.md`]);
  assert.match(merged, /^ours\n[^]*^edited 14$/m);
});

for (const [mergeMethod, replayChange] of /** @type {const} */ ([
  ['squash', true],
  ['squash', false],
  ['rebase', false],
  ['keep', false],
])) {
  it(`lands private work of another node (${mergeMethod}, conflict repair ${replayChange})`, async t => {
    const { prepare, finalize, advance, agent, base, work } =
      await privateProject(t);
    await advance();
    const landing = {
      createdBy: 'merge-queue',
      metadata: {
        deterministic: true,
        replayChange,
        mergeMethod,
        mergeHead: work,
        reviewedBase: base,
      },
    };
    const workspace = await prepare(landing);
    const result = await finalize(workspace, landing);
    assert.equal(result.error, null);
    const landed = await agent(workspace.cwd, ['show', 'HEAD:README.md']);
    assert.match(landed, /^ours\n[^]*\ntheirs\n$/);
  });
}

it('lands private work that has merged the same two branches as main, both begun before the reviewed range', async t => {
  const { prepare, finalize, fork, edit, merge, agent } =
    await privateProject(t);
  await fork(1);
  await fork(2);
  merge('fork1', 'work');
  const reviewedBase = merge('fork2', 'work');
  await edit('fork1', 14);
  await edit('fork2', 16);
  for (const branch of ['main', 'work']) {
    merge('fork1', branch);
    merge('fork2', branch);
  }
  const mergeHead = await edit('work', 18);
  const landing = {
    createdBy: 'merge-queue',
    metadata: {
      deterministic: true,
      mergeMethod: 'squash',
      mergeHead,
      reviewedBase,
    },
  };
  const workspace = await prepare(landing);
  const { error } = await finalize(workspace, landing);
  assert.equal(error, null);
  const landed = await agent(workspace.cwd, ['diff', 'HEAD^', 'HEAD']);
  assert.match(landed, /^\+edited 18$/m);
});

it('repairs the checks of private work another node has merged', async t => {
  const { prepare, finalize, agent, base, work } = await privateProject(t);
  const repair = {
    createdBy: 'merge-queue',
    baseRef: work,
    metadata: { mergeHead: work, repairFrom: base },
  };
  const workspace = await prepare(repair);
  const approved = await agent(workspace.cwd, ['diff', base, work]);
  assert.match(approved, /^\+ours$/m);
  await writeFile(join(workspace.cwd, 'new'), 'repaired\n');
  const { error, commits } = await finalize(workspace, repair);
  assert.equal(error, null);
  assert.equal(commits, 1);
});
