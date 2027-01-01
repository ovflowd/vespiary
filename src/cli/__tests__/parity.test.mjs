import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGitModule } from '#git/index.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';
import { createSourcesModule } from '#sources/index.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { appKey } from '#test/app-key.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { withStore } from '#test/sessions.mjs';
import { socketRoot } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { apiCalls, webFiles } from '#test/web-sources.mjs';
import { createUpdatesModule } from '#updates/index.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { Server } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Dashboard calls with no CLI counterpart on purpose: the WebAuthn ceremonies
 * need a browser authenticator, and the CLI authenticates through the unix
 * socket or a token instead of a passkey session.
 */
const FAKE_EDITOR = fileURLToPath(import.meta.resolve('#test/fake-editor.mjs'));
const FAKE_LOGIN = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

const BROWSER_ONLY = new Set([
  // The CLI checks PATH and installs locally with `install agents` and
  // `install tools`. Only the browser asks the daemon to do that for it.
  'GET /login-tools',
  'POST /login-tools/x',
  'GET /auth/state',
  'GET /auth/profile',
  'POST /auth/wizard',
  'POST /auth/setup/check',
  'POST /auth/invites/check',
  'POST /auth/register/options',
  'POST /auth/register/verify',
  'POST /auth/login/options',
  'POST /auth/login/verify',
  'POST /auth/logout',
  // A person's own Git accounts and names: only their session may touch them,
  // and the CLI is nobody in particular.
  'GET /notifications/push',
  'POST /notifications/push',
  'POST /notifications/push/check',
  'POST /notifications/push/x/test',
  'DELETE /notifications/push/x',
  'GET /auth/profile/git',
  'POST /auth/profile/git/accounts',
  'PATCH /auth/profile/git/accounts/x',
  'DELETE /auth/profile/git/accounts/x',
  'POST /auth/profile/git/accounts/x/test',
  'POST /auth/profile/git/device',
  'POST /auth/profile/git/device/x/poll',
  'GET /auth/profile/git/device/x/qr',
  'DELETE /auth/profile/git/device/x',
  'POST /auth/profile/git/profiles',
  'PATCH /auth/profile/git/profiles/x',
  'DELETE /auth/profile/git/profiles/x',
  // Linking a Git account is a sign-in of one's own in the browser.
  'GET /auth/profile/git/links',
  'POST /auth/profile/git/links',
  'POST /auth/profile/git/links/finish',
  'DELETE /auth/profile/git/links/x',
  // An owner removes somebody's account on the People page. The API takes the
  // socket too, but the command for it comes later.
  'DELETE /people/x/git/x',
  'DELETE /people/x/git-links/x',
  // The dashboard chat is a session's own thread: tokens and the socket are
  // refused, and the CLI has chat apps and `requests post` instead.
  'GET /messaging/web/commands',
  'GET /messaging/web/messages',
  'POST /messaging/web/messages',
  'POST /messaging/web/read',
  'POST /messaging/web/conversations',
  'PUT /messaging/web/uploads',
  'DELETE /messaging/web/uploads/x',
  // The server takes an upload or a restore only from an owner's passkey.
  // `vespiary restore <file>` restores on a stopped node.
  'POST /backups/upload',
  'POST /backups/x/restore',
  // Asked with that restore; on the server `vespiary restore` asks itself.
  'POST /backups/x/restore/credentials',
  // The kept backups are files in `backups/` of the data directory, which
  // `vespiary restore` takes by path. No command lists them yet.
  'GET /backups',
  // Only a person answers whether a check may be skipped, never the CLI, which
  // an agent on the server may use. `projects checks` says what is asked.
  'POST /projects/x/check-steps/answer',
]);

/**
 * Dashboard calls the CLI covers through a richer route: the node list comes
 * with cluster health from `/cluster/status`, and the setup wizard's one-shot
 * multi-section patch is a patch per section.
 */
const EQUIVALENT = new Map([
  // The CLI reads the snapshot and follows live through tmux attach -r.
  ['GET /orchestrators/x/pane/stream', 'GET /orchestrators/x/pane'],
  ['GET /nodes', 'GET /cluster/status'],
  ['PATCH /settings', 'PATCH /settings/x'],
  // The CLI sends a complete target through the route older daemons expose.
  ['PATCH /jobs/x/model', 'POST /jobs/x/model'],
  // `vespiary backup <file>` makes a new copy and saves it where you say.
  ['POST /backups', 'GET /backup'],
  ['GET /backups/x/file', 'GET /backup'],
]);

/**
 * Modules whose `start` would reach real tools or the network; their routes are
 * mounted, they are not started.
 */
const ROUTES_ONLY = new Set([
  'executor',
  'metrics',
  'janitor',
  'updates',
  'messaging',
  'orchestrator',
  'runners',
]);

/**
 * A git host whose device flow signs `fast` in at once and keeps `slow`
 * waiting, so the CLI reaches every device route without the network.
 */
const gitHost = createFakeHost({
  'POST https://git.invalid/login/device/code': {
    body: {
      device_code: 'dev',
      user_code: 'ABCD-1234',
      verification_uri: 'https://git.invalid/login/device',
      expires_in: 600,
      interval: 60,
    },
  },
  'GET https://api.github.com/user/repos': {
    body: [{ full_name: 'octo/site', default_branch: 'main' }],
  },
  'GET https://api.github.com/repos/octo/site/branches': {
    body: [{ name: 'main' }],
  },
  'POST https://git.invalid/login/oauth/access_token': call => ({
    body:
      call.body.client_id === 'fast'
        ? { access_token: 'gho_parity' }
        : { error: 'authorization_pending' },
  }),
});

/** @type {TestDaemon} */
let d;
const resources = new AsyncDisposableStack();
/** @type {string} */
let dir;
/** @type {Set<string>} */
const requests = new Set();

/**
 * A unix socket in front of the daemon's that notes every request line the CLI
 * sends.
 * @param {string} listenPath
 * @param {string} target
 * @returns {Promise<Server>}
 */
async function recordingProxy(listenPath, target) {
  const server = createServer(client => {
    const upstream = createConnection(target);
    let pending = '';
    client.on('data', chunk => {
      pending += chunk.toString('latin1');
      // A request line can follow the previous request's body without a line
      // break, so it is not anchored.
      for (const found of pending.matchAll(
        /(GET|POST|PUT|PATCH|DELETE) \/api\/v1(\/[^\s?]*)\S* HTTP\/1\.1\r\n/g
      )) {
        requests.add(`${found[1]} ${found[2]}`);
      }
      pending = pending.slice(-4096);
      upstream.write(chunk);
    });
    upstream.pipe(client);
    client.on('end', () => upstream.end());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  server.listen(listenPath);
  await once(server, 'listening');
  return server;
}

/**
 * Runs a command through the recording proxy. Commands may fail (a route that
 * answers 503 on an idle node still proves the CLI reaches it); the setup steps
 * that later commands depend on check their exit code.
 * @param {string[]} args
 * @param
 * {{ stdin?: string, check?: boolean, env?: Record<string, string>, interactive?: boolean, terminal?: boolean }}
 * [options]
 * @returns {Promise<CliResult>}
 */
async function run(args, options = {}) {
  const result = await cli(args, {
    terminal: options.terminal,
    env: {
      VESPIARY_SOCKET: join(dir, 'proxy.sock'),
      ADMIN_NOTE: 'from env',
      ...options.env,
    },
    stdin: options.stdin,
    cwd: d.home,
    interactive: options.interactive,
  });
  if (options.check) {
    assert.equal(
      result.code,
      0,
      `vespiary ${args.join(' ')}\n${result.stderr}`
    );
  }
  return result;
}

/**
 * @param {string[]} args
 * @param {{ stdin?: string }} [options]
 * @returns {Promise<any>}
 */
async function json(args, options) {
  const result = await run([...args, '--json'], { ...options, check: true });
  return result.json();
}

/**
 * A Claude CLI-login account whose fake CLI behaves as told.
 *
 * @param {Record<string, unknown>} behaviour - fake-login.json
 * @returns {Promise<string>} The account id
 */
const signInAccount = async behaviour => {
  const added = await json([
    'accounts',
    'add',
    '--accept-terms',
    'claude',
    '--cli-login',
    '--label',
    `sign-in-${Object.keys(behaviour).join('-') || 'plain'}`,
  ]);
  const home = join(d.home, 'accounts', added.id);
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'fake-login.json'), JSON.stringify(behaviour));

  return added.id;
};

/**
 * Resolves once a command listens for Ctrl-C, which a following command does
 * only once its sign-in started: a SIGINT or `--cancel` sent before then
 * would find nothing to stop. Call it before starting the command.
 *
 * @returns {Promise<void>}
 */
const listeningForCtrlC = () =>
  new Promise(resolve => {
    /** @param {string | symbol} event - The event a listener is added for */
    const added = event => {
      if (event === 'SIGINT') {
        process.off('newListener', added);
        resolve();
      }
    };

    process.on('newListener', added);
  });

/**
 * Reaches the sign-in routes the dashboard calls: a pasted code the fake CLI
 * refuses after the link's QR code, a sign-in cancelled with Ctrl-C while it
 * starts, and one stopped by account while another command follows it.
 *
 * @returns {Promise<void>}
 */
async function signInRoutes() {
  const refused = await signInAccount({});
  const failed = await run(['accounts', 'login', refused, '--qr'], {
    stdin: 'wrong-code#state\n',
    terminal: true,
  });
  assert.equal(failed.code, 1, failed.stderr);

  const slow = await signInAccount({ delayMs: 30_000 });
  const started = listeningForCtrlC();
  const pending = run(['accounts', 'login', slow]);
  await started;
  process.emit('SIGINT');
  const cancelled = await pending;
  assert.equal(cancelled.code, 130, cancelled.stderr);

  const following = listeningForCtrlC();
  const followed = run(['accounts', 'login', slow]);
  await following;
  const stopped = await run(['accounts', 'login', slow, '--cancel']);
  assert.equal(stopped.code, 0, stopped.stderr);
  const ended = await followed;
  assert.equal(ended.code, 1, ended.stderr);
}

/**
 * Reaches the git routes the dashboard calls: accounts (a token, a generated
 * SSH key, device sign-ins that finish, with the link's QR code, and that are
 * cancelled), profiles, mappings and checks.
 *
 * @returns {Promise<void>}
 */
async function gitRoutes() {
  await run(['git'], { check: true });
  await run(['git', 'doctor'], { check: true });
  await run(
    [
      'git',
      'accounts',
      'add',
      '--accept-terms',
      'pat',
      '--host',
      'github.com',
      '--secret',
      '-',
      '--default',
    ],
    {
      stdin: 'github_pat_parity\n',
      check: true,
    }
  );
  await run(
    [
      'git',
      'accounts',
      'add',
      '--accept-terms',
      'key',
      '--host',
      'git.invalid',
      '--type',
      'generic',
      '--method',
      'ssh',
      '--generate',
    ],
    {
      check: true,
    }
  );
  await run(['git', 'accounts', 'ls'], { check: true });
  await run(['git', 'accounts', 'set', 'pat', '--username', 'octo'], {
    check: true,
  });
  await run(['git', 'accounts', 'test', 'pat']);
  await run(['git', 'hosts', 'discover', 'github', 'https://git.invalid']);
  await run(
    [
      'git',
      'hosts',
      'permissions',
      'github',
      'https://git.invalid',
      '--auth',
      'fine-grained',
      '--selection',
      '{"code":"read"}',
    ],
    { check: true }
  );
  await run([
    'git',
    'hosts',
    'connect',
    'gitea',
    'https://gitea.invalid',
    'forge',
    '--auth',
    'oauth',
    '--selection',
    '{"profile":"read"}',
    '--client-id',
    'parity',
    '--accept-terms',
  ]);
  await run(['git', 'hosts', 'oauth-finish'], {
    stdin: 'https://example.test/integrations/git?code=example&state=unused\n',
  });
  await run(['git', 'hosts', 'verify', 'ga_unknown']);
  await run(['git', 'hosts', 'replace', 'ga_unknown', '{"code":"read"}'], {
    stdin: 'replacement-token\n',
  });
  const app = await d.services.git.createAccount(
    {
      label: 'ci-app',
      host: 'github.com',
      hostType: 'github',
      method: 'github-app',
      appId: '123',
      secret: appKey(),
    },
    {
      auth: 'app',
      baseUrl: 'https://github.com',
      selection: { ci: 'read' },
      needs: {},
      requestedAt: null,
      inspection: {
        login: 'ci-app',
        verifiedAt: 0,
        expiresAt: null,
        organizations: null,
        repositories: null,
        scopes: null,
        grants: [],
      },
    }
  );
  for (const [command, selected] of [
    ['enable-ci-write', 'write'],
    ['disable-ci-write', 'read'],
  ]) {
    await run(['git', 'hosts', command, app.id], { check: true });
    const updated = await d.services.git.getAccount(app.id);
    assert.equal(updated.connection?.selection.ci, selected);
    assert.equal(updated.secretRef, app.secretRef);
  }
  await run(
    [
      'git',
      'accounts',
      'login',
      '--accept-terms',
      'device',
      '--host',
      'git.invalid',
      '--type',
      'github',
      '--client-id',
      'fast',
      '--qr',
    ],
    {
      check: true,
      terminal: true,
    }
  );
  const polling = listeningForCtrlC();
  const waiting = run([
    'git',
    'accounts',
    'login',
    '--accept-terms',
    'slow',
    '--host',
    'git.invalid',
    '--type',
    'github',
    '--client-id',
    'slow',
  ]);
  await polling;
  process.emit('SIGINT');
  const cancelled = await waiting;
  assert.equal(cancelled.code, 130, cancelled.stderr);

  await run(
    [
      'git',
      'profiles',
      'add',
      'bot',
      '--user-name',
      'Bot',
      '--email',
      'bot@example.com',
      '--signing',
      'ssh',
      '--default',
    ],
    {
      check: true,
    }
  );
  await run(['git', 'profiles', 'ls'], { check: true });
  await run(['git', 'profiles', 'key', 'bot'], { check: true });
  await run(['git', 'profiles', 'set', 'bot', '--account', 'pat'], {
    check: true,
  });
  await run(['git', 'profiles', 'check', 'bot']);
  await run(
    ['git', 'map', 'set', 'demo', '--account', 'pat', '--profile', 'bot'],
    { check: true }
  );
  await run(['git', 'map', 'ls'], { check: true });
  await run(['git', 'map', 'rm', 'demo'], { check: true });
  await run(['git', 'profiles', 'rm', 'bot', '--yes'], { check: true });
  await run(['projects', 'repos'], { check: true });
  await run(['projects', 'repos', 'pat', '--search', 'site'], { check: true });
  await run(['projects', 'branches', 'pat', 'octo/site'], { check: true });
  await run(
    ['projects', 'import', 'git:pat', 'octo/site', '--name', 'imported'],
    {
      check: true,
    }
  );
  for (const use of [[], ['--github-projects']]) {
    await run(
      [
        'git',
        'map',
        'token',
        'imported',
        '--secret',
        'env:PROJECT_TOKEN',
        '--accept-terms',
        ...use,
      ],
      { check: true, env: { PROJECT_TOKEN: 'project-token-value' } }
    );
  }
  await run(['git', 'map', 'projects-account', 'imported', 'pat'], {
    check: true,
  });
  await run(['git', 'map', 'projects-account', 'imported'], { check: true });
  for (const use of [[], ['--github-projects']]) {
    await run(['git', 'map', 'token', 'imported', '--test', ...use], {
      check: true,
    });
    await run(['git', 'map', 'token', 'imported', '--remove', ...use], {
      check: true,
    });
  }
  await run(['projects', 'ci', 'imported', '--refresh'], { check: true });
  await run(['projects', 'checks', 'imported'], { check: true });
  await run(['projects', 'checks', 'imported', '--everything']);
  await run(['projects', 'ci', 'imported', '--fix', 'a'.repeat(40)]);
  await run(['projects', 'ci', 'imported', '--leave', 'step']);
  await run(['projects', 'rm', 'imported', '--yes'], { check: true });
  for (const account of ['pat', 'key', 'device']) {
    await run(['git', 'accounts', 'rm', account, '--yes'], { check: true });
  }
}

/**
 * Reaches the file remote routes the Projects page calls. Nothing listens on
 * port 9, so scans and pulls fail fast; the routes are reached all the same.
 *
 * @returns {Promise<void>}
 */
async function fileRemoteRoutes() {
  await run(
    [
      'projects',
      'sources',
      'add',
      '--accept-terms',
      'web',
      '--kind',
      'sftp',
      '--host',
      '127.0.0.1',
      '--port',
      '9',
      '--user',
      'deploy',
      '--password',
      '-',
    ],
    { check: true, stdin: 'pw\n' }
  );
  await run(['projects', 'sources', 'ls'], { check: true });
  await run(['projects', 'sources', 'show', 'web'], { check: true });
  await run(['projects', 'sources', 'update', 'web', '--user', 'other'], {
    check: true,
  });
  await run(['projects', 'sources', 'pin', 'web', '--yes']);
  await run(['projects', 'sources', 'pin', 'web', '--fingerprint', 'SHA256:x']);
  await run(['projects', 'sources', 'test', 'web']);
  await run(['projects', 'sources', 'browse', 'web', 'www']);
  await run(['projects', 'import', 'web', 'www', '--name', 'site'], {
    check: true,
  });
  await run(['projects', 'pull', 'site']);
  await run(['projects', 'snapshot', 'site'], { check: true });
  await run(['projects', 'set', 'site', 'maxAge', '10'], { check: true });
  await run(['projects', 'set', 'site', 'exclude', 'cache,*.log'], {
    check: true,
  });
  const site = await json(['projects', 'show', 'site']);
  assert.deepEqual(site.sync, { maxAgeMin: 10, exclude: ['cache', '*.log'] });
  await run(['projects', 'writes', '--project', 'site'], { check: true });
  await run(['projects', 'write', 'sw_none']);
  await run(['projects', 'write', 'sw_none', 'index.html']);
  await run(['projects', 'rm', 'site', '--yes'], { check: true });
  await run(['projects', 'sources', 'rm', 'web', '--yes'], { check: true });
}

/**
 * Reaches the Integrations routes the dashboard calls, adding a channel
 * through the umbrella's hand-off to `messaging add`. The channel is not
 * connected on a node without the hub, so its test answers 503 and still
 * reaches the route.
 *
 * @returns {Promise<void>}
 */
async function integrationRoutes() {
  const action = join(dir, 'catalog.json');
  await writeFile(
    action,
    JSON.stringify({
      action: 'hub',
      hub: { name: 'example', url: 'https://example.org/index.json' },
    })
  );
  await run(['mcp-servers', 'apply', action], { check: true });
  await run(['mcp-servers', 'ls'], { check: true });
  await run(['integrations', 'kinds'], { check: true });
  await run(
    [
      'integrations',
      'add',
      'telegram',
      '--accept-terms',
      '--id',
      'umbrella',
      '--bot-token',
      '-',
      '--disabled',
    ],
    { stdin: '123456:umbrella-token\n', check: true }
  );
  await run(['integrations', 'ls'], { check: true });
  await run(['integrations', 'ls', '--group', 'chat'], { check: true });
  await run(['integrations', 'show', 'chat:umbrella'], { check: true });
  await run(['integrations', 'accept', 'chat:umbrella', '--accept-terms'], {
    check: true,
  });
  await run(['integrations', 'test', 'chat:umbrella']);
  await run(['integrations', 'rm', 'chat:umbrella', '--yes'], { check: true });
}

before(async () => {
  const scratch = await mkdtempDisposable(join(socketRoot, 'vsp-parity-'));
  dir = resources.use(scratch).path;
  // Sign-ins run on pipes: a test must not need tmux.
  const modules = createDefaultModules()
    .map(module => {
      if (module.name === 'updates') {
        return createUpdatesModule({
          deps: {
            fetchJson: async () => [
              {
                tag_name: 'v1.0.0',
                draft: false,
                published_at: null,
                body: '- New feature',
              },
            ],
          },
        });
      }

      if (module.name === 'providers') {
        return createProvidersModule({ terminals: startPipeTerminal });
      }

      if (module.name === 'sources') {
        return createSourcesModule({ fetch: gitHost.fetch });
      }

      if (module.name === 'integrations') {
        return createIntegrationsModule({
          fetch: /** @type {typeof fetch} */ (
            /** @type {unknown} */ (gitHost.fetch)
          ),
        });
      }

      return module.name === 'git'
        ? createGitModule({ fetch: gitHost.fetch })
        : module;
    })
    .map(module =>
      ROUTES_ONLY.has(module.name)
        ? {
            name: module.name,
            routes: module.routes,
            rootRoutes: module.rootRoutes,
          }
        : module
    );
  d = await startTestDaemon({
    modules,
    seed: {
      projects: [],
      people: [],
      accounts: [],
      settings: {
        providers: {
          claude: { command: FAKE_LOGIN },
          codex: { command: '/nonexistent/codex' },
          opencode: { command: '/nonexistent/opencode' },
          grok: { command: '/nonexistent/grok', via: 'cli' },
        },
      },
    },
  });
  resources.use(d);
  const proxy = await recordingProxy(join(dir, 'proxy.sock'), d.socket);
  resources.use(proxy);
});

after(() => resources.disposeAsync());

/** Exercises the CLI equivalents of the owner dashboard approval actions. */
async function approvalRuleRoutes() {
  const owner = await d.services.people.create({
    name: 'Rules owner',
    roles: ['owner'],
  });
  const project = await d.services.projects.get('demo');
  const scope = [
    '--owner',
    owner.id,
    '--projects',
    project.id,
    '--kind',
    'round-limit',
    '--rounds',
    '5',
    '--until',
    new Date(Date.now() + 3600000).toISOString(),
  ];
  const rule = await json(['approvals', 'standing', 'create', ...scope]);
  assert.ok(rule.id);
  await run(['approvals', 'standing', 'list'], { check: true });
  await run(['approvals', 'standing', 'edit', rule.id, ...scope], {
    check: true,
  });
  await run(['approvals', 'standing', 'revoke', rule.id], { check: true });
  const approval = await d.services.approvals.create({
    kind: 'test',
    summary: 'Bulk approval',
    requestedBy: 'worker',
  });
  const result = await json(['approvals', 'bulk-approve', approval.ref]);
  assert.deepEqual(result.approved, [approval.ref]);
  const pending = await d.services.approvals.create({
    kind: 'test',
    summary: 'Reject in bulk',
    requestedBy: 'worker',
  });
  const denied = await json([
    'approvals',
    'bulk-decide',
    'deny',
    pending.ref,
    approval.ref,
  ]);
  assert.deepEqual(denied.decided, [pending.ref]);
  assert.equal(denied.skipped[0].id, approval.ref);
}

/** A daemon with a preview to confirm, since the folder project has no host. */
async function publishTaskRoute() {
  const digest = 'a'.repeat(64);
  const preview = {
    title: 'Sitemap',
    body: 'Include pages',
    repository: 'https://github.com/acme/web',
    visibility: 'public',
    digest,
  };
  /** @type {unknown[]} */
  const confirmations = [];
  await using server = httpServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
    }
    if (request.method === 'POST') {
      confirmations.push(JSON.parse(body));
    }
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        preview,
        task: { issue: { url: `${preview.repository}/issues/1` } },
      })
    );
  });
  const socket = join(dir, 'draft.sock');
  server.listen(socket);
  await once(server, 'listening');
  const path = join(dir, 'issue.sock');
  await using proxy = await recordingProxy(path, socket);
  for (const stdin of ['n', 'y']) {
    const result = await run(['tasks', 'make-issue', 'tk_example'], {
      interactive: true,
      stdin,
      env: { VESPIARY_SOCKET: path },
    });
    assert.match(result.stdout, /public/);
    assert.match(result.stdout, /Sitemap/);
    assert.match(result.stdout, /Include pages/);
    assert.equal(result.code === 0, stdin === 'y', result.stderr);
    assert.deepEqual(
      confirmations,
      stdin === 'y' ? [{ confirm: true, digest }] : []
    );
  }
}

/**
 * Writes a task down and does with it what the Tasks page does. A folder
 * project lands nothing, so its Start is refused.
 */
async function plannedTaskRoutes() {
  const added = await json(['tasks', 'add', 'Parity', '--project', 'demo']);
  const { id } = added.task;
  await publishTaskRoute();
  await run(['tasks', 'planned'], { check: true });
  await run(['tasks', 'set', id, '--title', 'Parity again'], { check: true });
  await run(['tasks', 'move', id, 'top'], { check: true });
  const other = await json(['tasks', 'add', 'Beside', '--project', 'demo']);
  await run(['tasks', 'move', id, '--after', other.task.id], { check: true });
  await run(['tasks', 'show', id], { check: true });
  await run(['tasks', 'start', id], { interactive: true, stdin: 'n' });
  const refused = await run(['tasks', 'start', id, '--revision', '3']);
  assert.notEqual(refused.code, 0);
  // There is no job and no Git account here, so these only reach their routes.
  const unknown = [
    ['tasks', 'link', id, 'j_missing'],
    ['tasks', 'candidates', 'tk_missing'],
    ['tasks', 'unlink', id, 'j_missing'],
    ['tasks', 'issues', '--project', 'demo'],
    ['tasks', 'add-issue', '12', '--project', 'demo'],
  ];

  for (const args of unknown) {
    const answer = await run(args);
    assert.notEqual(answer.code, 0, args.join(' '));
  }

  await taskBoardRoutes(id);
  await taskGoalRoutes(id);
}

/**
 * Makes a goal, looks at it and deletes it, as the Tasks page does. A folder
 * project lands nothing, so its Start is refused.
 *
 * @param {string} id - A task of the project `demo`
 */
async function taskGoalRoutes(id) {
  const made = await json([
    'tasks',
    'goals',
    'add',
    'Site',
    '--project',
    'demo',
  ]);
  const goal = made.goal.id;
  await run(['tasks', 'set', id, '--goal', goal], { check: true });
  await run(['tasks', 'planned', '--goal', goal], { check: true });

  for (const args of [
    ['ls'],
    ['show', goal],
    ['set', goal, '--title', 'A site'],
    ['plan', goal],
  ]) {
    await run(['tasks', 'goals', ...args], { check: true });
  }

  for (const args of [
    ['start', goal, '--plan', 'stale'],
    ['pause', goal],
  ]) {
    const answer = await run(['tasks', 'goals', ...args]);
    assert.notEqual(answer.code, 0, args.join(' '));
  }

  await run(['tasks', 'goals', 'start', goal], { interactive: true });
  await run(['tasks', 'goals', 'rm', goal, '--yes'], { check: true });
}

/**
 * Makes a board, fills it and deletes it, as the Tasks page does.
 *
 * @param {string} id - A task of the project `demo`
 */
async function taskBoardRoutes(id) {
  const made = await json([
    'tasks',
    'boards',
    'add',
    'Picked',
    '--tasks',
    'added',
    '--project',
    'demo',
  ]);

  for (const args of [
    ['ls'],
    ['set', 'Picked', '--name', 'Chosen', '--column', 'Later'],
    ['candidates', made.board.id],
    ['put', made.board.id, id],
    ['show', made.board.id, '--by-column'],
    ['move', made.board.id, id, 'Later'],
    ['take', made.board.id, id],
    ['rm', made.board.id],
  ]) {
    await run(['tasks', 'boards', ...args], { check: true });
  }
}

/** Lists and dismisses alerts as their page does. */
async function alertRoutes() {
  const ids = [];
  for (const text of ['Stuck twice', 'Stuck twice', 'Still wrong']) {
    const { id } = await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'general', text },
    });
    ids.push(id);
  }
  const open = await run(['alerts', 'ls'], { check: true });
  assert.match(open.stdout, /needs action +warning +2 .*Stuck twice/);
  await run(['alerts', 'dismiss', 'x']);
  const none = await run(['alerts', 'dismiss', '999999999'], { check: true });
  assert.match(none.stdout, /nothing dismissed/);
  await d.services.eventsLog.append('alert', {
    data: { level: 'info', kind: 'review.autopilot', cta: 'Land', text: 'Go' },
  });
  const reader = await d.services.tokens.create({
    label: 'alerts-reader',
    role: 'observer',
  });
  for (const [remote, asked] of /** @type {const} */ ([
    [[], /needs action .*Go/],
    [['--url', d.url, '--token', reader.token], /info .*Go/],
  ])) {
    const seen = await run(['alerts', 'ls', ...remote], { check: true });
    assert.match(seen.stdout, asked);
  }
  await run(['alerts', 'dismiss', String(ids[1])], { check: true });
  const left = await run(['alerts', 'ls'], { check: true });
  assert.doesNotMatch(left.stdout, /Stuck twice/);
  assert.match(left.stdout, /Still wrong/);
  const past = await run(['alerts', 'ls', '--history'], { check: true });
  assert.match(past.stdout, /Dismissed +warning +2 .*Stuck twice/);
  const landings = [];
  for (const id of ['j_one', 'j_two']) {
    const { id: alert } = await d.services.eventsLog.append('alert', {
      subject: { kind: 'job', id },
      data: {
        level: 'info',
        kind: 'review.autopilot',
        status: 'approved',
        cta: 'Land',
        alertTitle: 'Ready to land',
      },
    });
    landings.push(alert);
  }
  const ready = await run(['alerts', 'ls'], { check: true });
  for (const id of landings) {
    assert.match(ready.stdout, new RegExp(`${id} .* 1 .*Ready to land`));
  }
}

describe('CLI parity with the dashboard', () => {
  it(
    'reaches every route the dashboard calls',
    { timeout: 120_000 },
    async () => {
      await run(['status'], { check: true });
      await run(['capacity'], { check: true });
      await run(['capacity', '--reset'], { check: true });
      await run(['notifications'], { check: true });
      await run(['followups', 'metrics'], { check: true });
      await run(['followups', 'ls'], { check: true });
      await run(['followups', 'ls', '--for', 'person'], { check: true });
      await run(['followups', 'clean-up', 'demo']);
      await run(['followups', 'show', 'unfiled']);
      await run(['followups', 'job', 'unfiled']);
      await run(['followups', 'dismiss', 'unfiled']);
      await run(['followups', 'export', 'unfiled']);
      await run(['notifications', '--action', 'readAll'], { check: true });
      await alertRoutes();
      await run(['events', '--since', '0', '--limit', '1'], { check: true });
      await run(
        ['events', '--recent', '--limit', '10', '--type', 'job.queued'],
        { check: true }
      );
      await run(['janitor', 'report']);
      await run(['janitor', 'run']);
      await run(['signer', 'status']);

      await using backups = await tempDirectory('backups-');
      await run(['backup', join(backups.path, 'copy.vbak')], { check: true });
      await run(['backup-key', 'show'], { check: true });
      await run(['backup-key', 'change', '--yes'], { check: true });

      await run(['config', 'get', 'swarm'], { check: true });
      await run(['config', 'get', 'dashboard'], { check: true });
      await run(['config', 'get', 'orchestrator'], { check: true });
      await run(['config', 'get', 'messaging'], { check: true });
      await run(['config', 'get', 'requests'], { check: true });
      await run(['config', 'get', 'landing'], { check: true });
      await run(['config', 'schema'], { check: true });
      await run(['config', 'set', 'swarm.maxAttempts', '4'], { check: true });
      await run(['config', 'edit', 'instance'], {
        check: true,
        interactive: true,
        env: {
          EDITOR: `${process.execPath} ${FAKE_EDITOR} name edited-by-cli`,
        },
      });
      const edited = await json(['config', 'get', 'instance.name']);
      assert.equal(edited.value, 'edited-by-cli');
      await run(['config', 'reset', 'janitor', '--yes'], { check: true });
      await run(['config', 'import', '-'], {
        stdin: 'seed:\n  settings:\n    swarm: { maxAttempts: 5 }\n',
        check: true,
      });

      await using folder = await tempDirectory('project-');
      await run(['projects', 'add', 'demo', '--path', folder.path], {
        check: true,
      });
      // An import turns off what only the dashboard turns on.
      await run(['config', 'import', '-', '--force'], {
        stdin: `seed:\n  projects:\n    - { name: demo, sourceKind: path, source: ${folder.path}, orchestratorApproves: false }\n`,
        check: true,
      });
      await run(['projects', 'ls'], { check: true });
      await run(['projects', 'show', 'demo'], { check: true });
      await run(['projects', 'policy', 'demo'], { check: true });
      await run(['projects', 'policy', 'demo', '--cleanup']);
      await run(['projects', 'set', 'demo', 'branch', 'main'], { check: true });
      await fileRemoteRoutes();

      const account = await json(
        ['accounts', 'add', '--accept-terms', 'opencode', '--api-key', '-'],
        { stdin: 'sk-or-test\n' }
      );
      await run(['accounts', 'ls'], { check: true });
      await run(['accounts', 'show', account.id], { check: true });
      await run(['accounts', 'update', account.id, '--weight', '2'], {
        check: true,
      });
      await run(['accounts', 'test', account.id]);
      await run(['accounts', 'rm', account.id, '--yes'], { check: true });
      const login = await json([
        'accounts',
        'add',
        '--accept-terms',
        'codex',
        '--cli-login',
      ]);
      assert.match(
        login.login.command,
        /^CODEX_HOME=\S+ \/nonexistent\/codex login$/
      );
      await run(['accounts', 'login', login.id, '--print'], { check: true });
      await signInRoutes();

      await run(['people', 'add', 'alice', '--role', 'approver'], {
        check: true,
      });
      await run(['people', 'ls'], { check: true });
      await run(['people', 'set', 'alice', 'prefer-dm', 'on'], { check: true });
      await run(['people', 'link', 'alice', 'telegram', '12345'], {
        check: true,
      });
      await run(['people', 'unlink', 'alice', 'telegram', '12345'], {
        check: true,
      });
      await run(['people', 'link-code', 'alice'], { check: true });
      await run(['people', 'names', 'alice', '--force'], { check: true });

      const job = await json(
        ['queue', 'add', '--project', 'demo', '--title', 'parity', '-'],
        { stdin: 'do it\n' }
      );
      const second = await json(
        [
          'queue',
          'add',
          '--project',
          'demo',
          '--title',
          'second',
          '--node',
          d.daemon.ctx.nodeId,
          '-',
        ],
        { stdin: 'more\n' }
      );
      await run(['queue', 'ls'], { check: true });
      await run(['queue', 'move', second.id, 'top'], { check: true });
      await run(['providers', 'show', 'codex'], { check: true });
      await run(['providers', 'models', 'codex'], { check: true });
      const demo = await d.services.projects.get('demo');
      await d.services.projects.update(demo.id, {
        providerOverrides: { codex: { effort: 'high' } },
      });
      const projectTarget = await json([
        'queue',
        'model',
        second.id,
        'codex:gpt-5.5',
      ]);
      assert.equal(projectTarget.effort, 'high');
      await d.services.projects.update(demo.id, { providerOverrides: {} });
      await d.services.settings.update('swarm', {
        nodeModels: [
          { nodeId: d.daemon.ctx.nodeId, provider: 'codex', effort: 'medium' },
        ],
      });
      const nodeTarget = await json([
        'queue',
        'model',
        second.id,
        'codex:gpt-5.5',
      ]);
      assert.equal(nodeTarget.effort, 'medium');
      await run(['queue', 'prio', second.id, '5'], { check: true });
      await run(['queue', 'node', second.id, 'any'], { check: true });
      await run(['queue', 'park', second.id], { check: true });
      await run(['queue', 'resume', second.id], { check: true });
      await run(['queue', 'cancel', second.id], { check: true });
      const restored = await json([
        'queue',
        'again',
        second.id,
        '--start-fresh',
      ]);
      assert.equal(restored.mode, 'resumed');
      assert.equal(restored.job.id, second.id);
      await run(['queue', 'cancel', second.id], { check: true });
      await run(['queue', 'retry', second.id], { check: true });
      await run(['jobs', 'ls'], { check: true });
      await run(['merge-queue', 'settings'], { check: true });
      await run(['merge-queue', 'settings', '{"maxRetries":4}'], {
        check: true,
      });
      await run(['merge-queue', 'ls'], { check: true });
      await run(['merge-queue', 'add', job.id]);
      await run(['jobs', 'show', job.id], { check: true });
      for (const detached of [true, false]) {
        const args = ['jobs', 'stack', job.id];
        if (detached) {
          args.push('--detach');
        }
        const result = await json(args);
        assert.deepEqual(result, { id: job.id, detached });
      }
      await run(['jobs', 'comments', job.id], { check: true });
      await run(['jobs', 'comment', job.id, 'Checking this job.'], {
        check: true,
      });
      await run(['references', 'resolve', '@pe_unknown'], { check: true });
      await run(['references', 'search', 'demo'], { check: true });
      await run(['jobs', 'logs', job.id], { check: true });
      await run(['jobs', 'logs', job.id, '--pretty'], { check: true });
      await run(['jobs', 'logs', job.id, '--stderr'], { check: true });
      await run(['jobs', 'logs', job.id, '--setup'], { check: true });
      await run(['jobs', 'result', job.id]);
      await run(['jobs', 'diff', job.id]);
      await run(['jobs', 'diff', job.id, 'README.md']);
      await run(['tasks', 'ls'], { check: true });
      await plannedTaskRoutes();
      await run(['jobs', 'push', job.id]);
      await run(['jobs', 'pause-autopilot', job.id]);
      await run(['jobs', 'dismiss-autopilot', job.id, '--yes'], {
        check: true,
      });
      await run(['jobs', 'stop-autopilot', job.id]);
      await run(['jobs', 'usage', job.id], { check: true });
      await run(['jobs', 'samples', job.id], { check: true });
      await run(['queue', 'clear', '--yes'], { check: true });
      const rerun = await json(['queue', 'rerun', job.id]);
      assert.equal(rerun.metadata.rerunOf, job.id);
      await run(['queue', 'cancel', rerun.id], { check: true });
      await run(['jobs', 'ls', '--state', 'cancelled', '--limit', '1'], {
        check: true,
      });
      await run(['jobs', 'rm', job.id, '--yes'], { check: true });
      const removed = await json(['jobs', 'rm', '--all', '--yes']);
      assert.equal(removed.deleted, 2);

      const request = await json(['requests', 'add', '-'], {
        stdin: 'a question\n',
      });
      await run(['requests', 'close-obsolete'], { check: true });
      await run(['requests', 'ls'], { check: true });
      await run(['requests', 'show', request.id], { check: true });
      await run(['requests', 'reply', request.id, 'an answer'], {
        check: true,
      });
      await run(['requests', 'close', request.id], { check: true });
      const blocked = await run(['requests', 'reply', request.id, 'again']);
      assert.equal(blocked.code, 1);
      assert.match(
        blocked.stderr,
        /the request is closed. An admin or orchestrator can reopen it before you reply/
      );
      assert.ok(
        blocked.stderr.includes(`vespiary requests reopen ${request.id}`)
      );
      await run(['requests', 'reopen', request.id], { check: true });

      await run(['approvals', 'ls'], { check: true });
      await approvalRuleRoutes();
      for (const [action, summary] of [
        ['approve', 'one'],
        ['deny', 'two'],
        ['cancel', 'three'],
        ['dismiss', 'four'],
      ]) {
        const { ref } = await d.services.approvals.create({
          kind: 'test',
          summary,
          requestedBy: 'worker',
        });
        await run(['approvals', 'show', ref], { check: true });
        await run(['approvals', action, ref], { check: true });
      }

      const decision = await d.services.approvals.createDecision(
        {
          title: 'Release window',
          context: 'Choose a release window.',
          options: [
            { label: 'Today', consequence: 'Release today.' },
            { label: 'Defer', consequence: 'Release later.' },
          ],
        },
        { by: 'token:orchestrator' }
      );
      await run(['approvals', 'choose', decision.ref, 'Defer'], {
        check: true,
      });

      await run(['board', 'set', 'all quiet'], { check: true });
      await run(['board'], { check: true });
      await run(['memory', 'list'], { check: true });

      const token = await json([
        'tokens',
        'create',
        '--role',
        'node',
        '--label',
        'parity',
      ]);
      await run(['tokens', 'ls'], { check: true });
      await run(['tokens', 'allow', token.id, '192.0.2.1']);
      await run(['tokens', 'revoke', token.id], { check: true });
      const old = await d.services.tokens.create({
        label: 'old-script',
        role: 'observer',
      });
      await withStore(d, store =>
        store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [old.id])
      );
      await run(['tokens', 'convert', old.id, '--for', 'alice'], {
        check: true,
      });
      await run(['tokens', 'switches'], { check: true });
      await run(['tokens', 'edit', old.id, '--access', 'jobs:read'], {
        check: true,
      });

      await run(['auth', 'passkeys'], { check: true });
      await run(['auth', 'rename', 'no-such-passkey', 'phone']);
      await run(['auth', 'move', 'no-such-passkey', 'alice']);
      await run(['auth', 'revoke', 'no-such-passkey', '--yes']);
      await run(['auth', 'invite', '--person', 'alice', '--label', 'phone'], {
        check: true,
      });
      await run(['people', 'invite', 'bob', '--role', 'member'], {
        check: true,
      });
      await run(['people', 'passkeys', 'bob'], { check: true });
      await run(['people', 'rm', 'bob', '--yes'], { check: true });
      const invites = await json(['auth', 'invites']);
      await run(['auth', 'uninvite', invites.invites[0].idHash], {
        check: true,
      });
      await run(['auth', 'sessions'], { check: true });
      await run(['auth', 'logout', '0'.repeat(64)]);
      await run(['auth', 'logout-all', '--yes'], { check: true });

      await d.services.nodes.register({
        id: 'n_paritytwo',
        name: 'two',
        role: 'member',
        version: '0.0.0',
      });
      await run(['nodes', 'ls'], { check: true });
      await run(['nodes', 'samples', d.daemon.ctx.nodeId], { check: true });
      await run(['nodes', 'add', 'parity-node', '--capabilities', 'files'], {
        check: true,
      });
      await run(['janitor', 'report', '--node', d.daemon.ctx.nodeId]);
      // Another node, so the check is queued instead of scanning this host.
      await run(['updates', 'cluster', 'preview'], { check: true });
      await run(['updates', 'ls'], { check: true });
      const notes = await run(['updates', 'releases', 'vespiary'], {
        check: true,
      });
      assert.match(notes.stdout, /New feature/);
      await run(['updates', 'check', '--node', 'n_paritytwo'], {
        check: true,
      });
      await run(['updates', 'apply', 'claude', '--node', 'n_paritytwo', '-y']);
      await run(['updates', 'cancel', '--node', 'n_paritytwo']);
      await run(['nodes', 'drain', 'n_paritytwo'], { check: true });
      await run(['nodes', 'undrain', 'n_paritytwo'], { check: true });
      await run(['nodes', 'capabilities', 'n_paritytwo'], { check: true });
      await run(['nodes', 'tunnel', 'n_paritytwo']);
      await run(['nodes', 'tunnel']);
      await run(['nodes', 'tunnel', '--history']);
      // 409 on this primary, which proves the command reaches the route.
      await run(['nodes', 'primary']);
      await run(['nodes', 'capabilities', 'n_paritytwo', '--enable', 'files'], {
        check: true,
      });
      await d.services.nodes.register({
        id: 'n_paritysat',
        name: 'sat',
        role: 'satellite',
        version: '0.0.0',
      });
      await run(['nodes', 'labels', 'n_paritysat', '--set', 'gpu'], {
        check: true,
      });
      await run(['nodes', 'labels', 'n_paritytwo'], { check: true });
      await run(['nodes', 'rm', 'n_paritytwo', '--yes'], { check: true });
      await run(['nodes', 'limits', d.daemon.ctx.nodeId, '--clear'], {
        check: true,
      });

      await run(
        [
          'runners',
          'add',
          '--accept-terms',
          'claude',
          '--node',
          d.daemon.ctx.nodeId,
          '--instances',
          '2',
          '--name',
          'parity',
          '--secret',
          '-',
        ],
        { stdin: 'environment-secret\n', check: true }
      );
      await run(['runners', 'ls'], { check: true });
      await run(['runners', 'show', 'parity'], { check: true });
      await run(['runners', 'set', 'parity', '--instances', '1'], {
        check: true,
      });
      await run(['runners', 'set', 'parity', '--secret', '-'], {
        stdin: 'rotated-secret\n',
        check: true,
      });
      for (const action of ['start', 'drain', 'restart']) {
        await run(['runners', action, 'parity'], { check: true });
      }
      await run(['runners', 'drain', 'parity/1'], { check: true });
      await run(['runners', 'stop', 'parity', '--yes'], { check: true });
      await run(['runners', 'logs', 'parity']);
      await run(['runners', 'doctor'], { check: true });
      await run(['runners', 'rm', 'parity', '--yes', '--delete-secret'], {
        check: true,
      });
      await run(['config', 'set', 'runners.codex.enabled', 'true'], {
        check: true,
      });
      await run(
        [
          'runners',
          'add',
          '--accept-terms',
          'codex',
          '--node',
          d.daemon.ctx.nodeId,
          '--instances',
          '1',
          '--name',
          'codexparity',
        ],
        { check: true }
      );
      // Not installed on this node: the calls still reach their routes.
      await run(['runners', 'login', 'codexparity/1']);
      await run(['runners', 'login', 'codexparity/1', '--status']);
      await run(['runners', 'pair', 'codexparity/1']);
      await run(['runners', 'rm', 'codexparity', '--yes'], { check: true });

      const self = d.daemon.ctx.nodeId;
      const upload = join(dir, 'drop.txt');
      await writeFile(upload, 'parity');
      await run(['nodes', 'files', 'list'], { check: true });
      await run(['nodes', 'files', 'roots', self]);
      await run(['nodes', 'files', 'ls', self, 'outbox']);
      await run(['nodes', 'files', 'stat', self, 'outbox', 'a.txt']);
      await run([
        'nodes',
        'files',
        'fetch',
        self,
        'outbox',
        'a.txt',
        '-o',
        '-',
      ]);
      await run(['nodes', 'files', 'put', self, 'inbox', upload]);
      await run(['nodes', 'files', 'queue', self], { check: true });
      await run(['nodes', 'files', 'unqueue', self, 'nosuchqueuedrop0']);
      await run(['nodes', 'files', 'held'], { check: true });
      await run(['nodes', 'files', 'accept', 'drop-nosuchholdid00']);
      await run(['nodes', 'files', 'reject', 'drop-nosuchholdid00']);
      await run(['nodes', 'files', 'policy', self, '--writes', 'ask'], {
        check: true,
      });

      await run(['orchestrator', 'status'], { check: true });
      await run(['orchestrator', 'pane']);
      for (const action of ['start', 'stop', 'restart', 'nudge']) {
        await run(['orchestrator', action]);
      }

      await run(['orchestrators', 'add', 'second', 'codex:gpt-5'], {
        check: true,
      });
      await run(['orchestrators', 'ls'], { check: true });
      await run(['orchestrators', 'set', 'second', '--enabled', 'off'], {
        check: true,
      });
      await run(['orchestrators', 'status', 'second'], { check: true });
      await run(['orchestrators', 'pane', 'second']);
      for (const action of ['start', 'stop', 'restart', 'nudge']) {
        await run(['orchestrators', action, 'second']);
      }
      await run(['orchestrators', 'rm', 'second', '--yes'], { check: true });

      await run(
        [
          'messaging',
          'add',
          '--accept-terms',
          'telegram',
          '--bot-token',
          '-',
          '--disabled',
        ],
        {
          stdin: '123456:telegram-token\n',
          check: true,
        }
      );
      await run(['messaging', 'ls'], { check: true });
      await run(['messaging', 'set', 'telegram', 'label', 'Team'], {
        check: true,
      });
      await run(['messaging', 'use-group', 'telegram', '-1009876543210'], {
        check: true,
      });
      for (const action of [
        'test',
        'groups',
        'connect',
        'disconnect',
        'logout',
      ]) {
        await run(['messaging', action, 'telegram']);
      }
      await run(['messaging', 'pair', 'telegram', '--timeout', '1s']);
      await run(['messaging', 'qr', 'telegram']);
      await run(['messaging', 'progress', 'verbose'], { check: true });
      await run(['messaging', 'rm', 'telegram', '--yes'], { check: true });

      await run(['providers'], { check: true });
      await run(['models', 'ls'], { check: true });
      await run(['models', 'search', 'coder'], { check: true });
      // A name the API refuses, so nothing reaches a real Ollama.
      await run(['models', 'pull', '--accept-terms', '../x', '--no-wait']);
      await run(['models', 'rm', '../x']);
      await run(['security', 'rules'], { check: true });
      await run(['security', 'check', 'rm', '-rf', '/'], { check: true });
      await run(['security', 'log'], { check: true });
      await run(['usage'], { check: true });
      await run(['usage', 'limits'], { check: true });
      await run(['audit'], { check: true });
      await run(['audit', '--follow', '0', '--limit', '1'], { check: true });
      await run(['logs'], { check: true });
      await gitRoutes();
      await integrationRoutes();
      await run(['people', 'roles'], { check: true });
      const blank = await json(['groups', 'add', 'Guests']);
      assert.deepEqual(blank.permissions, []);
      const copy = await json(['groups', 'add', 'Helpers', '--from', 'write']);
      assert.deepEqual(copy.permissions, ['ask', 'request', 'queue']);
      const renamed = await json(['groups', 'set', copy.id, '--name', 'Staff']);
      assert.equal(renamed.name, 'Staff');
      assert.deepEqual(renamed.permissions, copy.permissions);
      const changed = await json([
        'groups',
        'set',
        copy.id,
        '--permissions',
        'queue,approve',
      ]);
      assert.deepEqual(changed.permissions, ['approve', 'queue']);
      const listed = await run(['groups', 'ls'], { check: true });
      assert.match(listed.stdout, /Staff.*approve, queue/);
      const cleared = await json([
        'groups',
        'set',
        copy.id,
        '--permissions',
        'none',
      ]);
      assert.deepEqual(cleared.permissions, []);
      const invalidCopy = await run([
        'groups',
        'add',
        'Clone',
        '--from',
        blank.id,
      ]);
      assert.notEqual(invalidCopy.code, 0);
      const fixed = await run(['groups', 'set', 'read', '--name', 'Other']);
      assert.notEqual(fixed.code, 0);
      await run(['groups', 'rm', copy.id, '--yes'], { check: true });
      const remaining = await json(['groups', 'ls']);
      assert.ok(
        !remaining.groups.some((/** @type {any} */ item) => item.id === copy.id)
      );
      await run(['projects', 'members', 'demo'], { check: true });
      await run(['people', 'groups', 'alice', 'triage', '--project', 'demo'], {
        check: true,
      });
      await run(['projects', 'rm', 'demo', '--yes'], { check: true });
      await run(['people', 'rm', 'alice', '--yes'], { check: true });

      const recorded = [...requests].map(entry => {
        const [method, path] = entry.split(' ');
        return { method, path: /** @type {string} */ (path) };
      });
      const files = await webFiles();
      const { calls } = apiCalls(files);
      const wanted = new Set(calls.map(call => `${call.method} ${call.path}`));
      const missing = [];
      for (const call of wanted) {
        if (BROWSER_ONLY.has(call)) {
          continue;
        }
        const [method, path] = /** @type {[string, string]} */ (
          (EQUIVALENT.get(call) ?? call).split(' ')
        );
        const segments = path.split('/');
        const matches = (/** @type {string} */ other) => {
          const parts = other.split('/');
          return (
            parts.length === segments.length &&
            segments.every(
              (part, index) => part === 'x' || part === parts[index]
            )
          );
        };
        if (
          !recorded.some(
            entry => entry.method === method && matches(entry.path)
          )
        ) {
          missing.push(call);
        }
      }
      assert.deepEqual(
        missing.toSorted(),
        [],
        'dashboard routes no CLI command reaches'
      );
    }
  );
});
