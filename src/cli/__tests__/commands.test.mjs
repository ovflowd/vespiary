import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { json as readJson } from 'node:stream/consumers';
import { after, before, describe, it } from 'node:test';

import { createAuthModule } from '#api/auth/index.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { ownBuild } from '#core/build.mjs';
import { createMessagingModule } from '#messaging/index.mjs';
import { createPlatform as createMemoryPlatform } from '#messaging/platforms/memory.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { Platform, PlatformOptions } from '#messaging/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Record<string, string>} */
let env;
/** @type {ReturnType<typeof createMemoryPlatform> | undefined} */
let telegram;

it('changes a queue target on daemons that only expose the POST route', async t => {
  const requests = /** @type {unknown[]} */ ([]);
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/v1/jobs/j1/model') {
      res.writeHead(404).end();
      return;
    }
    const target = /** @type {Record<string, unknown>} */ (await readJson(req));
    requests.push(target);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'j1', ...target }));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const target = { provider: 'codex', model: null };
  for (const effort of [undefined, 'high']) {
    const result = await cli([
      'queue',
      'model',
      'j1',
      'codex',
      ...(effort ? ['--effort', effort] : []),
      '--url',
      `http://127.0.0.1:${address.port}`,
      '--json',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const expected = effort ? { ...target, effort } : target;
    assert.deepEqual(requests.at(-1), expected);
    assert.deepEqual(result.json(), { id: 'j1', ...expected });
  }
  assert.equal(requests.length, 2);
});

it('says what a change of an orchestrator saved, and what needs a restart', async t => {
  // Grok stands in for Claude Code during an outage.
  const status = {
    id: 'main',
    provider: 'grok',
    model: null,
    configured: { provider: 'claude', model: 'opus' },
    failover: { from: 'claude', since: 0, reason: 'it is signed out' },
  };
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(status));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  /** @param {string[]} args - What `orchestrators set main` gets */
  const set = args =>
    cli([
      'orchestrators',
      'set',
      'main',
      ...args,
      '--url',
      `http://127.0.0.1:${address.port}`,
    ]);

  for (const [args, said] of /** @type {const} */ ([
    [['--fallbacks', 'none'], 'main: fallbacks off'],
    [['--fallbacks', 'auto'], 'main: fallbacks in the usual order'],
    [['--fallbacks', 'grok,codex'], 'main: fallbacks grok, then codex'],
    [['--mode', 'headless'], 'main: claude:opus; restart it to apply'],
    [
      ['claude:opus', '--fallbacks', 'none'],
      'main: claude:opus, fallbacks off; restart it to apply',
    ],
  ])) {
    const { code, stdout, stderr } = await set([...args]);
    assert.equal(code, 0, stderr);
    assert.ok(stdout.trimEnd().endsWith(`orchestrator ${said}`), stdout);
  }

  for (const value of ['grok:grok-4', 'gemini', 'AUTO']) {
    const { code, stderr } = await set(['--fallbacks', value]);
    assert.notEqual(code, 0);
    assert.ok(stderr.includes(`${value} is not a provider`), stderr);
    assert.match(stderr, /"none", "auto" or provider ids/);
  }
});

/**
 * A Telegram adapter whose start fails the way a rejected bot token does: it
 * reports `error` and returns, so the hub keeps it as the channel's platform
 * and its group and member lists come back empty.
 * @param {PlatformOptions} options
 * @returns {Platform}
 */
function rejectedTelegram(options) {
  const platform = createMemoryPlatform(options);
  telegram = platform;
  // The memory platform keeps its state in private fields, so its methods
  // are overridden on the instance instead of on a copy.
  return Object.assign(platform, {
    platform: 'telegram',
    async start() {
      platform.memory.setStatus('error', 'getMe: 404 Not Found');
    },
    listGroups: async () => [],
    listMembers: async () => [],
  });
}

/**
 * Runs a command against the test daemon and expects exit code 0.
 * @param {string[]} args
 * @param {{ stdin?: string, env?: Record<string, string> }} [options]
 */
async function ok(args, options = {}) {
  const result = await cli(args, {
    env: { ...env, ...options.env },
    stdin: options.stdin,
    cwd: d.home,
  });
  assert.equal(result.code, 0, `vespiary ${args.join(' ')}\n${result.stderr}`);
  return result;
}

/**
 * Runs a command with `--json` and returns the parsed output.
 * @param {string[]} args
 * @param {{ stdin?: string, env?: Record<string, string> }} [options]
 */
async function json(args, options) {
  const result = await ok([...args, '--json'], options);
  return result.json();
}

/**
 * `vespiary config get <path> --json` → the value.
 * @param {string} path
 */
async function setting(path) {
  const entry = await json(['config', 'get', path]);
  return entry.value;
}

/**
 * Runs a command that must fail and returns its stderr.
 * @param {string[]} args
 * @param {{ stdin?: string }} [options]
 */
async function fails(args, options = {}) {
  const result = await cli(args, { env, stdin: options.stdin, cwd: d.home });
  assert.notEqual(
    result.code,
    0,
    `vespiary ${args.join(' ')} should fail\n${result.stdout}`
  );
  return result.stderr;
}

/**
 * Adds a file remote and a project on it.
 * @param {TestDaemon} daemon
 */
async function addFileProject(daemon) {
  await daemon.services.fileRemotes.create({
    name: 'box',
    kind: 'sftp',
    host: 'files.example',
    user: 'deploy',
    password: 'p',
  });
  await daemon.services.projects.create({
    name: 'from-box',
    sourceKind: 'sftp',
    remote: 'box',
    source: 'www',
  });
}

before(async () => {
  d = await startTestDaemon({
    modules: [
      createAuthModule(),
      createClusterModule(),
      createMessagingModule({
        factories: {
          telegram: rejectedTelegram,
          whatsapp: createMemoryPlatform,
        },
      }),
    ],
  });
  env = {
    VESPIARY_SOCKET: d.socket,
    OPENAI_KEY: 'sk-test-openai-123',
    TG_TOKEN: '123456:telegram-token',
  };
});

after(async () => {
  await d.stop();
});

describe('status and version', () => {
  it('prints status as JSON and as text', async () => {
    const status = await json(['status']);
    assert.equal(typeof status.node.id, 'string');
    const text = await ok(['status']);
    assert.match(text.stdout, /node/);
  });

  it('prints the version', async () => {
    const version = await json(['version']);
    assert.equal(version.node, process.versions.node);
    const build = await ownBuild();
    assert.equal(version.build, build);
    for (const args of [['--version'], ['version']]) {
      const plain = await ok(args);
      assert.equal(plain.stdout.trim(), version.version);
    }
  });

  it('reports an unreachable daemon clearly', async () => {
    const result = await cli(['status'], {
      env: { VESPIARY_SOCKET: join(d.home, 'nope.sock') },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot reach the Vespiary daemon/);
    const asJson = await cli(['status', '--json'], {
      env: { VESPIARY_SOCKET: join(d.home, 'nope.sock') },
    });
    assert.equal(JSON.parse(asJson.stderr).error.code, 'E_UNAVAILABLE');
  });

  it('talks to a remote daemon with --url and a token', async () => {
    const created = await json([
      'tokens',
      'create',
      '--role',
      'observer',
      '--label',
      'remote-cli',
    ]);
    const remote = await cli(['status', '--json', '--url', d.url], {
      env: { VESPIARY_TOKEN: created.token },
    });
    assert.equal(remote.code, 0, remote.stderr);
    const local = await json(['status']);
    assert.equal(remote.json().node.id, local.node.id);
    const literal = await cli([
      'status',
      '--json',
      '--url',
      d.url,
      '--token',
      created.token,
    ]);
    assert.equal(literal.code, 0, literal.stderr);
    assert.match(literal.stderr, /--token was given on the command line/);
    const denied = await cli(
      ['config', 'set', 'swarm.maxConcurrentJobs', '9', '--url', d.url],
      {
        env: { VESPIARY_TOKEN: created.token },
      }
    );
    assert.equal(denied.code, 1);
  });
});

describe('config', () => {
  it('sets typed values and reads them back', async () => {
    const entry = await json(['config', 'set', 'swarm.maxConcurrentJobs', '6']);
    assert.equal(entry.value, 6);
    const value = await json(['config', 'get', 'swarm.maxConcurrentJobs']);
    assert.deepEqual(value, {
      path: 'swarm.maxConcurrentJobs',
      value: 6,
      version: entry.version,
    });
    await ok(['config', 'set', 'orchestrator.enabled', 'off']);
    const enabled = await setting('orchestrator.enabled');
    assert.equal(enabled, false);
    const section = await setting('swarm');
    assert.equal(section.maxConcurrentJobs, 6);
    const all = await json(['config', 'get']);
    assert.ok('swarm' in all.sections && 'messaging' in all.sections);
    const text = await ok(['config', 'get', 'swarm']);
    assert.match(text.stdout, /maxConcurrentJobs: 6/);
  });

  it('rejects values the schema refuses', async () => {
    const notNumber = await fails([
      'config',
      'set',
      'swarm.maxConcurrentJobs',
      'many',
    ]);
    assert.match(notNumber, /expected/);
    const unknownSection = await fails(['config', 'get', 'nope.value']);
    assert.match(unknownSection, /nope/);
    const unknownKey = await fails(['config', 'set', 'swarm.maxJobs', '3']);
    assert.match(unknownKey, /maxJobs/);
    const enumValue = await fails([
      'config',
      'set',
      'orchestrator.mode',
      'screen',
    ]);
    assert.match(enumValue, /expected one of/);
  });

  it('refuses to open an editor without a terminal', async () => {
    const message = await fails(['config', 'edit', 'instance']);
    assert.match(message, /needs a terminal/);
  });

  it('adds to and removes from lists', async () => {
    await ok([
      'config',
      'add',
      'dashboard.origins',
      'https://hive.example.com',
      'https://hive2.example.com',
    ]);
    const added = await setting('dashboard.origins');
    assert.deepEqual(added, [
      'https://hive.example.com',
      'https://hive2.example.com',
    ]);
    await ok([
      'config',
      'add',
      'dashboard.origins',
      'https://hive.example.com',
    ]);
    await ok([
      'config',
      'remove',
      'dashboard.origins',
      'https://hive2.example.com',
    ]);
    const removed = await setting('dashboard.origins');
    assert.deepEqual(removed, ['https://hive.example.com']);
  });

  it('unsets a value back to its default and resets a section', async () => {
    await ok(['config', 'unset', 'swarm.maxConcurrentJobs']);
    const reset = await setting('swarm.maxConcurrentJobs');
    assert.equal(reset, 3);
    await ok(['config', 'set', 'swarm.maxConcurrentJobs', '5']);
    const needsYes = await fails(['config', 'reset', 'swarm']);
    assert.match(needsYes, /--yes/);
    await ok(['config', 'reset', 'swarm', '--yes']);
    const restored = await setting('swarm.maxConcurrentJobs');
    assert.equal(restored, reset);
  });

  it('stores secret fields encrypted, never echoing them', async () => {
    const set = await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'env:OPENAI_KEY',
      '--json',
    ]);
    assert.doesNotMatch(set.stdout, /sk-test-openai-123/);
    const stored = await setting('messaging.voice.openai.apiKey');
    assert.match(String(stored), /^secret:/);
    const literal = await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'sk-literal-value',
    ]);
    assert.match(literal.stderr, /given on the command line/);
    const piped = await ok(
      ['config', 'set', 'messaging.voice.openai.apiKey', '-'],
      { stdin: 'sk-from-stdin\n' }
    );
    assert.doesNotMatch(piped.stdout, /sk-from-stdin/);
    await ok(['config', 'set', 'messaging.voice.openai.apiKey', 'null']);
    const cleared = await setting('messaging.voice.openai.apiKey');
    assert.equal(cleared, null);
  });

  it('stores --string values verbatim and reads @file values', async () => {
    const file = join(d.home, 'prompt-extra.md');
    await writeFile(file, 'Always run the tests.\n');
    await ok(['config', 'set', 'orchestrator.promptAppend', `@${file}`]);
    const fromFile = await setting('orchestrator.promptAppend');
    assert.equal(fromFile, 'Always run the tests.');
    await ok([
      'config',
      'set',
      'orchestrator.promptAppend',
      '@literal',
      '--string',
    ]);
    const verbatim = await setting('orchestrator.promptAppend');
    assert.equal(verbatim, '@literal');
    await ok(['orchestrator', 'prompt', '--clear']);
    const viaCommand = await json(['orchestrator', 'prompt']);
    assert.equal(viaCommand.promptAppend, '');
  });

  it('prints the JSON schema', async () => {
    const schema = await json(['config', 'schema', 'swarm']);
    assert.ok(schema.properties.maxConcurrentJobs);
    const all = await json(['config', 'schema']);
    assert.ok(all.sections.messaging);
  });

  it('exports a seed without plaintext secrets and imports it idempotently', async () => {
    await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'env:OPENAI_KEY',
    ]);
    await ok([
      'projects',
      'add',
      'exported',
      '--git',
      'https://example.com/exported.git',
    ]);
    const out = join(d.home, 'seed.yaml');
    await ok(['config', 'export', '-o', out]);
    const text = await readFile(out, 'utf8');
    const mode = await stat(out);
    assert.equal(mode.mode & 0o777, 0o600);
    assert.doesNotMatch(text, /sk-test-openai-123/);
    assert.match(text, /env:VESPIARY_/);
    assert.match(text, /exported/);
    const exported = await json(['config', 'export', '--with-secret-refs']);
    assert.match(JSON.stringify(exported), /secret:/);

    const seedFile = join(d.home, 'import.yaml');
    await writeFile(
      seedFile,
      [
        'settings:',
        '  swarm:',
        '    maxConcurrentJobs: 7',
        'projects:',
        '  - name: imported',
        '    sourceKind: git',
        '    source: https://example.com/imported.git',
        'people:',
        '  - name: Importer',
        '    roles: [approver]',
        '',
      ].join('\n')
    );
    const first = await json(['config', 'import', seedFile]);
    assert.deepEqual(first.projects, ['imported']);
    assert.deepEqual(first.people, ['Importer']);
    const second = await json(['config', 'import', seedFile]);
    assert.deepEqual(second.projects, []);
    assert.deepEqual(second.people, []);
    const projects = await json(['projects', 'ls']);
    assert.equal(
      projects.projects.filter((/** @type {any} */ p) => p.name === 'imported')
        .length,
      1
    );
  });
});

describe('config export to another instance', () => {
  it('leaves out file projects, but keeps the people limited to them', async t => {
    const from = await startTestDaemon();
    t.after(() => from.stop());
    const to = await startTestDaemon();
    t.after(() => to.stop());
    await addFileProject(from);
    await from.services.people.create({
      name: 'Client',
      permissions: { projects: ['from-box'], actions: ['ask'] },
    });
    const file = join(from.home, 'seed.yaml');
    const written = await ok(['config', 'export', '-o', file], {
      env: { VESPIARY_SOCKET: from.socket },
    });
    assert.match(
      written.stderr,
      /file remote left out: from-box\. .*before you import/
    );
    const text = await readFile(file, 'utf8');
    assert.match(text, /^projects: \[\]$/m);

    await addFileProject(to);
    const report = await json(['config', 'import', file], {
      env: { VESPIARY_SOCKET: to.socket },
    });
    assert.deepEqual(report.people, ['Client']);
    const people = await to.services.people.list();
    const client = people.find(person => person.name === 'Client');
    assert.deepEqual(client?.permissions?.projects, ['from-box']);
  });
});

describe('projects, people and accounts', () => {
  it('manages projects', async () => {
    const created = await json([
      'projects',
      'add',
      'web',
      '--git',
      'git@github.com:org/web.git',
      '--branch',
      'main',
      '--setup',
      'npm ci',
      '--label',
      'gpu,linux',
    ]);
    assert.equal(created.name, 'web');
    assert.deepEqual(created.labels, ['gpu', 'linux']);
    const both = await fails([
      'projects',
      'add',
      'both',
      '--git',
      'x',
      '--path',
      '.',
    ]);
    assert.match(both, /exactly one of/);
    const updated = await json(['projects', 'set', 'web', 'branch', 'develop']);
    assert.equal(updated.defaultBranch, 'develop');
    await ok(['projects', 'set', 'web', 'push', 'off']);
    const shown = await json(['projects', 'show', 'web']);
    assert.equal(shown.pushBranches, false);
    const badKey = await fails(['projects', 'set', 'web', 'colour', 'blue']);
    assert.match(badKey, /colour/);
    const list = await ok(['projects', 'ls']);
    assert.match(list.stdout, /web/);
    await ok(['projects', 'rm', 'web', '--yes']);
    const gone = await fails(['projects', 'show', 'web']);
    assert.match(gone, /not found/);
  });

  it('manages people and their chat identities', async () => {
    const person = await json([
      'people',
      'add',
      'Alice',
      '--role',
      'owner,approver',
      '--identity',
      'telegram:123456',
    ]);
    assert.deepEqual(person.roles, ['owner', 'approver']);
    const linking = await ok(['people', 'link', 'Alice', 'slack', 'U0123']);
    assert.match(
      linking.stderr,
      /no slack channel is set up, so Vespiary neither hears nor reaches slack:U0123; add one with `vespiary messaging add slack`/
    );
    const linked = await json(['people', 'show', 'Alice']);
    assert.deepEqual(linked.identities, {
      telegram: ['123456'],
      slack: ['U0123'],
    });
    await ok(['people', 'unlink', 'Alice', 'telegram', '123456']);
    await ok(['people', 'set', 'Alice', 'preferDm', 'on']);
    const updated = await json(['people', 'show', 'Alice']);
    assert.equal(updated.preferDm, true);
    assert.deepEqual(updated.identities, { slack: ['U0123'] });
    const code = await json(['people', 'link-code', 'Alice', '--ttl', '30m']);
    assert.equal(typeof code.code, 'string');
    const badRole = await fails(['people', 'add', 'Eve', '--role', 'emperor']);
    assert.match(badRole, /role/);
    await ok(['projects', 'add', 'site', '--path', '.']);
    const bob = await json([
      'people',
      'add',
      'Bob',
      '--role',
      'member',
      '--alias',
      'Bobby,B',
      '--description',
      'Designer',
      '--allow',
      'ask,request',
      '--projects',
      'site',
      '--chats',
      'group',
    ]);
    assert.deepEqual(bob.aliases, ['Bobby', 'B']);
    assert.equal(bob.description, 'Designer');
    assert.deepEqual(bob.permissions, {
      actions: ['ask', 'request'],
      projects: ['site'],
      chats: ['group'],
      channels: null,
    });
    await ok(['people', 'set', 'bobby', 'aliases', 'Rob']);
    await ok(['people', 'set', 'Rob', 'description', '-']);
    const allowed = await ok(['people', 'allow', 'Bob', 'none']);
    assert.match(allowed.stdout, /Bob may nothing; every project/);
    const scoped = await json([
      'people',
      'allow',
      'Bob',
      'approve',
      '--channels',
      'wa',
      '--projects',
      'all',
    ]);
    assert.deepEqual(scoped.permissions.channels, ['wa']);
    assert.equal(scoped.permissions.projects, null);
    const reset = await json(['people', 'allow', 'Bob', 'default']);
    assert.equal(reset.permissions, null);
    assert.deepEqual(reset.aliases, ['Rob']);
    assert.equal(reset.description, '');
    const observes = await ok(['people', 'set', 'Bob', 'roles', 'observer']);
    assert.match(
      observes.stdout,
      /Bob is an observer and may ask; every project; DMs and groups/
    );
    const member = await ok(['people', 'set', 'Bob', 'roles', 'member']);
    assert.match(
      member.stdout,
      /Bob is a member and may ask, request; every project/
    );
    const listed = await ok(['people', 'ls']);
    assert.match(listed.stdout, /ask, request; every project/);
    const badAction = await fails(['people', 'allow', 'Bob', 'fly']);
    assert.match(badAction, /permission/);
    await ok(['people', 'rm', 'Bob', '--yes']);
    await ok(['projects', 'rm', 'site', '--yes']);
    const lastOwner = await fails(['people', 'rm', 'Alice', '--yes']);
    assert.match(lastOwner, /Alice is the last owner/);
    const demoted = await fails(['people', 'set', 'Alice', 'roles', 'member']);
    assert.match(demoted, /last owner/);
    await ok(['people', 'add', 'Carol', '--role', 'owner']);
    await ok(['people', 'rm', 'Alice', '--yes']);
  });

  it('manages accounts without ever printing a credential', async () => {
    const created = await ok(
      [
        'accounts',
        'add',
        '--accept-terms',
        'codex',
        '--label',
        'work',
        '--api-key',
        'env:OPENAI_KEY',
        '--weight',
        '2',
        '--json',
      ],
      {}
    );
    assert.doesNotMatch(created.stdout, /sk-test-openai-123/);
    const account = created.json();
    assert.equal(account.provider, 'codex');
    assert.equal(account.weight, 2);
    const login = await json([
      'accounts',
      'add',
      '--accept-terms',
      'claude',
      '--label',
      'laptop',
      '--cli-login',
    ]);
    assert.equal(login.authKind, 'cli_login');
    const noCredential = await fails([
      'accounts',
      'add',
      '--accept-terms',
      'grok',
    ]);
    assert.match(noCredential, /--api-key|--oauth-token|--cli-login/);
    await ok(['accounts', 'disable', 'codex/work']);
    const shown = await json(['accounts', 'show', 'codex/work']);
    assert.equal(shown.id, account.id);
    const list = await json(['accounts', 'ls']);
    const work = list.accounts.find(
      (/** @type {any} */ a) => a.label === 'work'
    );
    assert.equal(work.enabled, false);
    assert.deepEqual(work.usageWindows, []);
    assert.doesNotMatch(JSON.stringify(list), /sk-test-openai-123/);
    await d.services.usageWindows.record({
      provider: 'codex',
      accountId: work.id,
      windows: [
        {
          kind: 'weekly',
          usedPercent: 64.4,
          resetsAt: Date.now() + 3 * 60 * 60_000,
          windowMinutes: 10_080,
          observedAt: Date.now(),
        },
      ],
    });
    const table = await ok(['accounts', 'ls']);
    assert.match(table.stdout, /WEEK/);
    assert.match(table.stdout, /64% \(in 3h\)/);
    const limits = await ok(['usage', 'limits']);
    assert.match(limits.stdout, /codex\s+work\s+week\s+64\.4%/);
    await ok([
      'accounts',
      'update',
      'codex/work',
      '--label',
      'office',
      '--weight',
      '3',
    ]);
    await ok(['accounts', 'enable', 'codex/office']);
    const shared = await ok(['accounts', 'ls', '--provider', 'codex']);
    assert.match(shared.stdout, /SHARE/);
    assert.match(shared.stdout, /office .* 3 +100\.0%/);
    const kept = await json([
      'accounts',
      'update',
      'codex/office',
      '--weight',
      '0',
    ]);
    assert.equal(kept.weight, 0);
    const reserved = await ok(['accounts', 'ls', '--provider', 'codex']);
    assert.match(reserved.stdout, /office .* 0 +0\.0%/);
    await ok(['accounts', 'rm', 'codex/office', '--yes']);
    await ok(['accounts', 'rm', login.id, '--yes']);
  });
});

/** @param {string} ref - An approval, as `approvals show` prints it */
const shownLines = async ref => {
  const { stdout } = await ok(['approvals', 'show', ref]);
  return stdout.split('\n');
};

describe('queue, jobs, requests, approvals and board', () => {
  before(async () => {
    await ok([
      'projects',
      'add',
      'api',
      '--git',
      'https://example.com/api.git',
    ]);
  });

  it('enqueues, reorders, parks, resumes and cancels jobs', async () => {
    const first = await json([
      'queue',
      'add',
      'fix the login bug',
      '--provider',
      'codex:gpt-5.5',
      '--effort',
      'high',
      '-p',
      'api',
      '--priority',
      '5',
    ]);
    const second = await json(
      ['queue', 'add', '-', '-p', 'api', '-t', 'Docs', '--mode', 'ro'],
      {
        stdin: 'write the docs\n',
      }
    );
    assert.equal(first.state, 'queued');
    assert.equal(first.effort, 'high');
    assert.equal(first.model, 'gpt-5.5');
    assert.equal(second.title, 'Docs');
    const noProject = await fails(['queue', 'add', 'orphan']);
    assert.match(noProject, /project/);
    const current = await json(['status']);
    await ok(['nodes', 'drain', current.node.id]);
    try {
      const waiting = await json(['queue', 'ls', '--limit', '1']);
      assert.deepEqual(waiting.held, {
        total: 2,
        reasons: { 'node draining': 2 },
      });
      const status = await json(['status']);
      assert.deepEqual(status.held, waiting.held);
      const text = await ok(['status']);
      assert.match(text.stdout, /held.*node draining/);
    } finally {
      await ok(['nodes', 'undrain', current.node.id]);
    }
    const listed = await json(['queue', 'ls']);
    assert.deepEqual(
      listed.jobs.map((/** @type {any} */ job) => job.id),
      [first.id, second.id]
    );
    const found = await json(['queue', 'ls', '--search', 'DOCS']);
    assert.deepEqual(
      found.jobs.map((/** @type {any} */ job) => job.id),
      [second.id]
    );
    const movedText = await ok(['queue', 'move', second.id, 'top']);
    assert.match(
      movedText.stdout,
      new RegExp(`${second.id} moved top: #1 \\(priority now 5, was 0\\)`)
    );
    const moved = await json(['queue', 'ls']);
    assert.equal(moved.jobs[0].id, second.id);
    const changed = await json(['queue', 'model', first.id, 'ollama:qwen3:8b']);
    assert.equal(changed.model, 'qwen3:8b');
    const pinned = await json(['queue', 'node', first.id, current.node.id]);
    assert.equal(pinned.nodeAffinity, current.node.id);
    const anywhere = await ok(['queue', 'node', first.id, 'any']);
    assert.match(anywhere.stdout, /runs on any node/);
    const nowhere = await fails(['queue', 'node', first.id, 'n_nowhere']);
    assert.match(nowhere, /not found/);
    await ok(['queue', 'prio', first.id, '10']);
    const shown = await json(['queue', 'show', first.id]);
    assert.equal(shown.priority, 10);
    assert.equal(shown.position, 1);
    const shownText = await ok(['queue', 'show', second.id]);
    assert.match(shownText.stdout, /position:\s+2/);
    await ok(['queue', 'park', first.id]);
    const parked = await json(['jobs', 'show', first.id]);
    assert.equal(parked.state, 'parked');
    await ok(['queue', 'resume', first.id]);
    await ok(['queue', 'cancel', first.id, '--reason', 'not needed']);
    const cancelled = await json(['jobs', 'show', first.id]);
    assert.equal(cancelled.state, 'cancelled');
    const badWhere = await fails(['queue', 'move', second.id, 'sideways']);
    assert.match(badWhere, /up|down|top|bottom/);
    const needsYes = await fails(['queue', 'clear']);
    assert.match(needsYes, /Cancel 1 queued job\(s\)\? .*--yes/);
    const unknownProject = await fails(['queue', 'clear', '--project', 'nope']);
    assert.match(unknownProject, /nope/);
    assert.doesNotMatch(unknownProject, /--yes/);
    const nothingParked = await ok(['queue', 'clear', '--state', 'parked']);
    assert.match(nothingParked.stdout, /nothing to clear/);
    const cleared = await json(['queue', 'clear', '--yes']);
    assert.equal(cleared.cancelled, 1);
    const history = await json([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '10',
    ]);
    assert.equal(history.jobs.length, 2);
    const usage = await json(['jobs', 'usage', first.id]);
    assert.equal(usage.jobId, first.id);
    const text = await ok(['jobs', 'ls']);
    assert.match(text.stdout, /cancelled/);
    const paged = await ok([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '1',
    ]);
    assert.match(
      paged.stdout,
      new RegExp(`1-1 of 2 \\(older: --before ${second.id}\\)`)
    );
    const older = await ok([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--limit',
      '1',
      '--before',
      second.id,
    ]);
    assert.match(
      older.stdout,
      new RegExp(`2-2 of 2 \\(newer: --after ${first.id}\\)`)
    );
    const bothWays = await fails([
      'jobs',
      'ls',
      '--before',
      first.id,
      '--after',
      second.id,
    ]);
    assert.match(bothWays, /not both/);
    const searched = await json([
      'jobs',
      'ls',
      '--state',
      'cancelled',
      '--search',
      first.id.toUpperCase(),
    ]);
    assert.deepEqual(
      searched.jobs.map((/** @type {any} */ job) => job.id),
      [first.id]
    );

    const rerun = await json(['queue', 'rerun', first.id]);
    assert.equal(rerun.metadata.rerunOf, first.id);
    const rerunText = await ok(['jobs', 'show', rerun.id]);
    assert.match(rerunText.stdout, new RegExp(`rerun of:\\s+${first.id}`));
    const busy = await fails(['jobs', 'rm', rerun.id, '--yes']);
    assert.match(busy, /only succeeded, failed or cancelled/);
    const nothingNamed = await fails(['jobs', 'rm']);
    assert.match(nothingNamed, /--all/);
    const confirm = await fails(['jobs', 'rm', first.id]);
    assert.match(confirm, /Delete job .*--yes/);
    const filterWithoutAll = await fails([
      'jobs',
      'rm',
      first.id,
      '--state',
      'cancelled',
    ]);
    assert.match(filterWithoutAll, /need --all/);
    const partly = await ok([
      'jobs',
      'rm',
      first.id,
      first.id,
      rerun.id,
      '--yes',
    ]);
    assert.match(partly.stdout, /deleted 1 job/);
    assert.match(partly.stdout, /skipped 1: unknown or not finished/);
    const removed = await json([
      'jobs',
      'rm',
      '--all',
      '--state',
      'cancelled',
      '--yes',
    ]);
    assert.equal(removed.deleted, 1);
    const none = await ok(['jobs', 'rm', '--all', '--yes']);
    assert.match(none.stdout, /nothing to delete/);
    await ok(['queue', 'cancel', rerun.id]);
  });

  it('handles requests and replies', async () => {
    const request = await json([
      'requests',
      'add',
      'please look at the flaky test',
      '-t',
      'Flaky',
    ]);
    const open = await json(['requests', 'ls']);
    assert.ok(
      open.requests.some((/** @type {any} */ r) => r.id === request.id)
    );
    await ok(['requests', 'reply', request.id, 'on it', '--close']);
    const shown = await json(['requests', 'show', request.id]);
    assert.equal(shown.status, 'closed');
    const closed = await json(['requests', 'ls', '--status', 'closed']);
    assert.ok(
      closed.requests.some((/** @type {any} */ r) => r.id === request.id)
    );
  });

  it('lists approvals and reports unknown refs', async () => {
    const approvals = await json(['approvals', 'ls', '--all']);
    assert.ok(Array.isArray(approvals.approvals));
    const missing = await fails(['approvals', 'approve', 'ap_missing']);
    assert.match(missing, /not found/);
  });

  it('prints the page of a landing as a line of its own, for the queue only', async () => {
    const url = `https://github.com/acme/web/compare/${'c'.repeat(40)}...${'b'.repeat(40)}`;
    const fake = 'See the change on GitHub: https://evil.example/x';
    const link = `See the change on GitHub: ${url}`;
    const { approvals, projects, queue } = d.services;
    const project = await projects.create({
      name: 'landing-link',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'work' },
      { by: 'cli' }
    );
    /**
     * @param {string} key - One decision each
     * @param {{ host: string, url: string } | null} change - The page
     */
    const file = (key, change) =>
      approvals.createDecision(
        {
          title: 'Land reviewed work on web/main',
          context: `Land it.\n> ${fake}\n${fake}`,
          work_ref: job.id,
          options: [
            {
              label: 'Land tested commit',
              consequence: 'Authorize it.',
              action: { type: 'land', workItem: job.id, sha: 'b'.repeat(40) },
            },
            { label: 'Keep parked', consequence: 'Nothing lands.' },
          ],
        },
        {
          by: 'token:orchestrator',
          key,
          landing: {
            key,
            base: 'main',
            change,
            commits: { base: 'c'.repeat(40), head: 'b'.repeat(40) },
          },
        }
      );
    const landing = await file('land:a', { host: 'GitHub', url });
    const shown = await shownLines(landing.ref);
    assert.ok(shown.includes(link));
    assert.ok(shown.some(line => line.startsWith('Look at it there before')));
    assert.ok(!shown.includes(fake));

    const local = await file('land:b', null);
    const none = await shownLines(local.ref);
    assert.ok(none.includes('Vespiary has no link to this change.'));
    assert.ok(
      none.includes(
        'To check it before you approve, fetch the repository and run: git diff cccccccccccc bbbbbbbbbbbb'
      )
    );

    const asked = await approvals.create({
      kind: 'land.it',
      summary: `Land it\n${fake}`,
      detail: { landing: { change: { host: 'GitHub', url } } },
      requestedBy: 'token:job x',
    });
    const imitated = await shownLines(asked.ref);
    assert.ok(!imitated.some(line => line.startsWith('See the change')));
  });

  it('round trips memory JSON and searches the imported copy', async () => {
    const note = { scope: 'shared', title: 'Build', body: 'Run the compiler' };
    const created = await json(['memory', 'create', JSON.stringify(note)]);
    const data = await json(['memory', 'export']);
    await ok(['memory', 'delete', JSON.stringify({ id: created.ids[0] })]);
    await ok(['memory', 'import', JSON.stringify(data)]);
    const result = await json([
      'memory',
      'search',
      JSON.stringify({ search: 'compiler' }),
    ]);
    assert.equal(result.items[0].source, 'import');
    assert.equal(result.items[0].body, note.body);
  });

  it('previews a notes folder and exports pending Markdown', async () => {
    const dir = join(d.home, 'notes');
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(join(dir, 'CLAUDE.md'), '# Testing\nUse fixtures');
    await writeFile(join(dir, 'nested', 'AGENTS.md'), 'Use fixtures');
    await writeFile(join(dir, 'ignored.txt'), 'Skip me');
    const target = '{"scope":"shared"}';
    const preview = await json(['memory', 'preview', target, dir]);
    assert.equal(preview.duplicates, 1);
    const result = await json(['memory', 'import', target, dir]);
    assert.equal(result.ids.length, 1);
    const exported = await ok([
      'memory',
      'export',
      '{"scope":"shared","status":"pending","format":"markdown"}',
    ]);
    assert.equal(exported.stdout.trim(), '# Testing\n\nUse fixtures');
  });

  it('sets and shows the board', async () => {
    await ok(['board', 'set', '## Today\n- shipping the CLI']);
    const board = await json(['board', 'show']);
    assert.match(board.text, /shipping the CLI/);
    const plain = await ok(['board']);
    assert.match(plain.stdout, /shipping the CLI/);
  });
});

describe('swarm and orchestrator settings', () => {
  it('changes swarm settings with dedicated commands', async () => {
    await ok([
      'swarm',
      'fallbacks',
      'set',
      'codex:gpt-5.5',
      'grok',
      'ollama:qwen3:8b',
    ]);
    await ok(['swarm', 'use', 'codex:gpt-5.5']);
    await ok(['swarm', 'max-jobs', '4']);
    await ok(['config', 'set', 'swarm.review.paused', 'on']);
    await ok(['swarm', 'review', 'on']);
    await ok(['swarm', 'review', 'rounds', '2']);
    const { value: swarm } = await json(['swarm', 'show']);
    assert.equal(swarm.provider, 'codex');
    assert.deepEqual(swarm.fallbacks, [
      'codex:gpt-5.5',
      'grok',
      'ollama:qwen3:8b',
    ]);
    await ok(['swarm', 'fallbacks', 'set']);
    assert.equal(swarm.model, 'gpt-5.5');
    assert.equal(swarm.maxConcurrentJobs, 4);
    assert.deepEqual(swarm.review, {
      paused: false,
      enabled: true,
      provider: null,
      autoExtend: true,
      autoExtendRounds: 3,
      maxTotalRounds: 12,
      maxRounds: 2,
      convergence: 'converge',
      softLimit: 4,
      autoShipWhenTriaged: false,
      autoCleanUp: false,
    });
    const badProvider = await fails(['swarm', 'use', 'gemini']);
    assert.match(badProvider, /unknown provider/);
  });

  it("changes the orchestrator's provider and reports missing runtime routes", async () => {
    await ok([
      'orchestrator',
      'use',
      'claude:opus',
      '--mode',
      'headless',
      '--effort',
      'max',
    ]);
    const settings = await setting('orchestrator');
    assert.equal(settings.provider, 'claude');
    assert.equal(settings.model, 'opus');
    assert.equal(settings.effort, 'max');
    assert.equal(settings.mode, 'headless');
    /** @param {string} value - What --fallbacks takes */
    const fallbacks = async value => {
      await ok(['orchestrator', 'use', 'claude', '--fallbacks', value]);
      const saved = await setting('orchestrator');
      return saved.fallbacks;
    };
    const listed = await fallbacks('grok, codex');
    assert.deepEqual(listed, ['grok', 'codex']);
    const off = await fallbacks('none');
    assert.deepEqual(off, []);
    const usual = await fallbacks('auto');
    assert.deepEqual(usual, ['claude', 'grok', 'codex']);
    const unknown = await fails([
      'orchestrator',
      'use',
      'claude',
      '--fallbacks',
      'grok,gemini',
    ]);
    assert.match(unknown, /gemini is not a provider/);
    await ok(['orchestrator', 'disable']);
    const disabled = await setting('orchestrator.enabled');
    assert.equal(disabled, false);
    const status = await fails(['orchestrator', 'status']);
    assert.match(status, /not supported by this daemon/);
  });
});

describe('messaging', () => {
  it('adds, configures and removes a channel without exposing its token', async () => {
    const missingToken = await fails([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
    ]);
    assert.match(missingToken, /--bot-token/);
    const added = await ok([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
      '--bot-token',
      'env:TG_TOKEN',
      '--group',
      '-1001234567890',
      '--disabled',
      '--json',
    ]);
    assert.doesNotMatch(added.stdout, /telegram-token/);
    const channel = added.json();
    assert.equal(channel.id, 'telegram');
    assert.match(channel.secrets.botToken, /^secret:/);
    await ok(['messaging', 'set', 'telegram', 'label', 'Team chat']);
    await ok(['messaging', 'set', 'telegram', 'progress', 'off']);
    await ok(['messaging', 'use-group', 'telegram', '-1009876543210']);
    const stored = await setting('messaging.channels.telegram');
    assert.equal(stored.label, 'Team chat');
    assert.equal(stored.progress, false);
    assert.equal(stored.group, '-1009876543210');
    const shown = await json(['messaging', 'show', 'telegram']);
    assert.equal(shown.id, 'telegram');
    const status = await json(['messaging', 'status', 'telegram']);
    assert.equal(status.status, 'disabled');
    const list = await json(['messaging', 'ls']);
    assert.equal(list.channels.length, 2);
    const person = await ok([
      'people',
      'add',
      'Tess',
      '--role',
      'member',
      '--identity',
      'telegram:42',
      '--identity',
      'discord:4242',
    ]);
    assert.doesNotMatch(person.stderr, /telegram/);
    assert.match(person.stderr, /no discord channel is set up/);
    await ok(['people', 'rm', 'Tess', '--yes']);
    const badGroup = await fails([
      'messaging',
      'use-group',
      'telegram',
      'not-a-chat',
    ]);
    assert.match(badGroup, /group/);
    await ok(['messaging', 'progress', 'verbose', '--brief', 'off']);
    await ok(['messaging', 'approvals', '--timeout', '15m', '--in-dm', 'on']);
    await ok([
      'messaging',
      'voice',
      'openai',
      '--api-key',
      'env:OPENAI_KEY',
      '--model',
      'whisper-1',
    ]);
    const messaging = await setting('messaging');
    assert.equal(messaging.progress.level, 'verbose');
    assert.equal(messaging.progress.dailyBrief, null);
    assert.equal(messaging.approvals.timeoutSec, 900);
    assert.equal(messaging.approvals.inDm, true);
    assert.equal(messaging.voice.transcriber, 'openai');
    assert.match(messaging.voice.openai.apiKey, /^secret:/);
    const baseUrl = 'https://stt.example/v1';
    const voice = ['messaging', 'voice', 'openai', '--base-url', baseUrl];
    const sameKey = await fails(voice);
    assert.match(sameKey, /enter its API key again .*--api-key -/);
    await ok([...voice, '--api-key', '-'], { stdin: 'sk-stt\n' });
    const moved = await setting('messaging.voice.openai.baseUrl');
    assert.equal(moved, baseUrl);
    const clear = 'vespiary config set messaging.voice.openai.apiKey null';
    assert.ok(sameKey.includes(clear), sameKey);
    await ok(clear.split(' ').slice(1));
    const keyless = 'http://stt.lan/v1';
    await ok([...voice.slice(0, -1), keyless]);
    const local = await setting('messaging.voice.openai');
    assert.equal(local.baseUrl, keyless);
    assert.equal(local.apiKey, null);

    const apiRoot = 'https://bots.example';
    const setRoot = ['messaging', 'set', 'telegram', 'option.apiRoot', apiRoot];
    const sameToken = await fails(setRoot);
    assert.match(
      sameToken,
      /enter its botToken again .*vespiary config edit messaging/
    );
    const editor = join(d.home, 'editor.mjs');
    await writeFile(
      editor,
      `import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const text = readFileSync(file, 'utf8')
  .replace(/botToken: secret:\\S+/, 'botToken: 123:new')
  .replace('options: {}', 'options: { apiRoot: "${apiRoot}" }');
writeFileSync(file, text);
`
    );
    const edited = await cli(['config', 'edit', 'messaging'], {
      env: { ...env, EDITOR: `${process.execPath} ${editor}` },
      cwd: d.home,
      interactive: true,
    });
    assert.equal(edited.code, 0, edited.stderr);
    const root = await setting('messaging.channels.telegram.options.apiRoot');
    assert.equal(root, apiRoot);

    const exported = await json(['config', 'export', '--with-secret-refs']);
    const { messaging: saved } = exported.settings;
    const file = join(d.home, 'messaging.yaml');
    await writeFile(file, JSON.stringify({ settings: { messaging: saved } }));
    await ok(['config', 'import', file, '--force', '--accept-terms']);
    const imported = await setting('messaging');
    assert.deepEqual(imported, saved, 'its own references import again');
    await ok(['messaging', 'rm', 'telegram', '--yes']);
    const remaining = await json(['messaging', 'ls']);
    assert.equal(remaining.channels.length, 1);
    assert.equal(remaining.channels[0].platform, 'web');
  });

  it('says what a channel needs first, as the daemon words it', async () => {
    await ok([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
      '--id',
      'broken',
      '--bot-token',
      'env:TG_TOKEN',
    ]);
    await waitUntil(
      async () => {
        const status = await json(['messaging', 'status', 'broken']);
        return status.status === 'error';
      },
      { what: 'the broken channel to report an error' }
    );
    for (const command of ['groups', 'members']) {
      const result = await cli(['messaging', command, 'broken'], {
        env,
        cwd: d.home,
      });
      assert.equal(result.code, 1, `messaging ${command}\n${result.stdout}`);
      assert.match(
        result.stderr,
        /messaging channel broken is in error \(getMe: 404 Not Found\): reconnect it once that is fixed \(`vespiary messaging connect broken`\)/
      );
      assert.doesNotMatch(
        `${result.stdout}${result.stderr}`,
        /add the bot|no members visible/
      );
    }
    telegram?.memory.setStatus('connected');
    const groups = await ok(['messaging', 'groups', 'broken']);
    assert.match(
      `${groups.stdout}${groups.stderr}`,
      /no groups visible: add the bot to a group first/
    );
    const off = await ok([
      'messaging',
      'add',
      '--accept-terms',
      'whatsapp',
      '--id',
      'later',
      '--disabled',
    ]);
    assert.match(off.stdout, /next: vespiary messaging enable later/);
    await ok(['messaging', 'rm', 'later', '--yes']);
    const pair = await fails(['messaging', 'pair', 'broken']);
    assert.match(pair, /telegram channels connect with a token/);
    const test = await fails(['messaging', 'test', 'broken']);
    assert.match(test, /broken has no group yet: pick one first/);
    await ok(['messaging', 'disconnect', 'broken']);
    const down = await fails(['messaging', 'members', 'broken']);
    assert.match(
      down,
      /broken is disconnected: connect it first \(`vespiary messaging connect broken`\)/
    );
    await ok(['messaging', 'rm', 'broken', '--yes']);
  });

  it('pairs, shows and unlinks a WhatsApp number only while that applies', async () => {
    await ok([
      'messaging',
      'add',
      '--accept-terms',
      'whatsapp',
      '--id',
      'phone',
    ]);
    await waitUntil(
      async () => {
        const status = await json(['messaging', 'status', 'phone']);
        return status.status === 'connected';
      },
      { what: 'the WhatsApp channel to connect' }
    );
    const qr = await ok(['messaging', 'qr', 'phone']);
    assert.match(`${qr.stdout}${qr.stderr}`, /phone is paired and connected/);
    const pair = await fails(['messaging', 'pair', 'phone']);
    assert.match(
      pair,
      /phone is already paired: to link another phone, unlink it first \(`vespiary messaging logout phone`\)/
    );
    await ok(['messaging', 'logout', 'phone']);
    const again = await fails(['messaging', 'logout', 'phone']);
    assert.match(again, /phone is not paired: there is nothing to unlink/);
    const groups = await fails(['messaging', 'groups', 'phone']);
    assert.match(
      groups,
      /phone is not paired: pair it first \(`vespiary messaging pair phone`\)/
    );
    const idle = await ok(['messaging', 'qr', 'phone']);
    assert.match(
      `${idle.stdout}${idle.stderr}`,
      /no pairing in progress \(status needs_pairing\)/
    );
    await ok(['messaging', 'rm', 'phone', '--yes']);
  });
});

describe('tokens, secrets, nodes, auth, usage and audit', () => {
  it('creates, lists and revokes tokens', async () => {
    await d.services.people.create({ name: 'Tess', roles: ['approver'] });
    const created = await ok([
      'tokens',
      'create',
      '--for',
      'tess',
      '--allow',
      'approve,queue',
      '--label',
      'ci',
      '--ttl',
      '30d',
    ]);
    const token = created.stdout.trim();
    assert.match(token, /^vsp_/);
    assert.match(created.stderr, /acts as Tess, ends in 30d.*not shown again/);
    const list = await json(['tokens', 'ls']);
    const ci = list.tokens.find((/** @type {any} */ t) => t.label === 'ci');
    assert.equal(ci?.person.name, 'Tess');
    assert.deepEqual(ci?.permissions, ['approve', 'queue']);
    assert.doesNotMatch(JSON.stringify(list), new RegExp(token));
    await ok(['tokens', 'create', '--role', 'observer', '--label', 'graphs']);
    const kept = await ok([
      'tokens',
      'create',
      '--for',
      'tess',
      '--allow',
      'none',
      '--ttl',
      'never',
    ]);
    assert.match(kept.stderr, /never ends/);
    const table = await ok(['tokens', 'ls']);
    assert.match(table.stdout, /label +whose +may +scope/i);
    assert.match(table.stdout, / ci +Tess +approve,queue /);
    assert.match(table.stdout, / Tess +only read /);
    assert.match(table.stdout, / graphs +nobody +role observer /);
    await ok(['tokens', 'revoke', ci.id]);
    const badRole = await fails(['tokens', 'create', '--role', 'god']);
    assert.match(badRole, /role/);
    const badWord = await fails(['tokens', 'create', '--allow', 'fly']);
    assert.match(badWord, /permission must be one of ask, request/);
    const both = await fails([
      'tokens',
      'create',
      '--allow',
      'none',
      '--role',
      'observer',
    ]);
    const neither = await fails(['tokens', 'create', '--label', 'x']);

    for (const text of [both, neither]) {
      assert.match(text, /say what it may do with --allow/);
    }

    for (const mixed of [
      ['--role', 'admin', '--for', 'tess'],
      ['--allow', 'none', '--for', 'tess', '--scope', 'job:j_1'],
    ]) {
      const text = await fails(['tokens', 'create', ...mixed]);
      assert.match(text, /a person is for permissions, and a scope for a role/);
    }
    const posing = await fails([
      'tokens',
      'create',
      '--role',
      'admin',
      '--scope',
      'oauth:oc_1',
    ]);
    assert.match(posing, /only for MCP clients that sign in/);
  });

  it('stores and rotates secrets from stdin', async () => {
    const created = await json(['secrets', 'add', '-', '--label', 'webhook'], {
      stdin: 'hunter2\n',
    });
    assert.match(created.ref, /^secret:/);
    const list = await ok(['secrets', 'ls', '--json']);
    assert.doesNotMatch(list.stdout, /hunter2/);
    await ok(['secrets', 'rotate', created.id, '-'], { stdin: 'hunter3\n' });
    await ok(['secrets', 'rm', created.id, '--yes']);
  });

  it('lists nodes with cluster health', async () => {
    const nodes = await json(['nodes', 'ls']);
    assert.ok(nodes.nodes.length >= 1);
    const [node] = nodes.nodes;
    assert.equal(
      typeof node.running,
      'number',
      'each node counts the jobs it holds'
    );
    // No cluster.capacity: swarm.maxConcurrentJobs, whatever it is now.
    const { limit, source, settings } = node.jobCapacity;
    assert.equal(source, 'settings');
    assert.equal(limit, settings);
    const table = await ok(['nodes', 'ls']);
    assert.match(
      table.stdout,
      new RegExp(` ${limit} \\(swarm\\.maxConcurrentJobs\\) `)
    );
    const shown = await json(['nodes', 'show', node.id]);
    assert.equal(shown.id, node.id);
    await ok(['nodes', 'drain', node.id]);
    await ok(['nodes', 'undrain', node.id]);
  });

  it('marks a node that runs another build', async () => {
    const { nodes } = d.services;
    await nodes.register({
      id: 'n_drifted',
      name: 'drifted',
      role: 'satellite',
      version: '1.2.3',
    });
    await nodes.heartbeat('n_drifted', { stats: { build: '0123456789ab' } });

    const table = await ok(['nodes', 'ls']);
    assert.match(table.stdout, / 1\.2\.3 \(other build\) /);
    assert.equal(table.stdout.match(/other build/g)?.length, 1);
    await nodes.remove('n_drifted', { by: 'test' });
  });

  it('says that removing a satellite ends its token', async () => {
    const { nodes, tokens } = d.services;
    await nodes.register({
      id: 'n_retired',
      name: 'retired',
      role: 'satellite',
      version: '1',
    });
    const { token } = await tokens.create({
      label: 'retired',
      role: 'node',
      scope: 'node:n_retired',
    });

    const asked = await fails(['nodes', 'rm', 'n_retired']);
    assert.match(asked, /token ends with it/);
    const kept = await tokens.verify(token);
    assert.ok(kept, 'nothing is removed before it is confirmed');

    const removed = await ok(['nodes', 'rm', 'n_retired', '--yes']);
    assert.match(removed.stdout, /sign-ins on that machine stay there/);
    const ended = await tokens.verify(token);
    assert.equal(ended, null);
  });

  it('manages dashboard access', async () => {
    const code = await json(['setup-code']);
    assert.equal(code.completed, false);
    assert.match(code.code, /^\w{4}-\w{4}$/);
    const passkeys = await json(['auth', 'passkeys']);
    assert.deepEqual(passkeys.passkeys, []);
    const noPerson = await fails(['auth', 'invite', '--label', 'phone']);
    assert.match(noPerson, /--person/);
    const unknown = await fails(['people', 'invite', 'Zed']);
    assert.match(unknown, /person Zed not found/);
    const invite = await json([
      'people',
      'invite',
      'Zed',
      '--role',
      'approver',
      '--label',
      'phone',
      '--ttl',
      '2h',
    ]);
    assert.equal(invite.label, 'phone');
    assert.equal(invite.created, true);
    assert.equal(invite.person.name, 'Zed');
    assert.match(invite.url, /#\/invite\//);
    const zed = await json(['people', 'show', 'Zed']);
    assert.deepEqual(zed.roles, ['approver']);
    const text = await ok(['auth', 'invite', '--person', 'zed']);
    assert.match(text.stdout, /#\/invite\//);
    assert.match(
      text.stdout,
      /adds a passkey for Zed, who may do on the dashboard what their roles allow/
    );
    const badRole = await fails(['people', 'invite', 'Yan', '--role', 'boss']);
    assert.match(badRole, /role/);
    const access = await json(['people', 'passkeys', 'Zed']);
    assert.deepEqual(access.passkeys, []);
    assert.equal(access.invites.length, 2);
    assert.equal(access.invites[0].person.name, 'Zed');
    const shown = await ok(['people', 'passkeys', 'Zed']);
    assert.match(shown.stdout, /Zed has no passkey/);
    const invites = await json(['auth', 'invites']);
    assert.equal(invites.invites.length, 2);
    const listed = await ok(['auth', 'invites']);
    assert.match(listed.stdout, /PERSON/);
    for (const open of invites.invites) {
      const withdrawn = await json(['auth', 'uninvite', open.idHash]);
      assert.equal(withdrawn.revoked, true);
    }
    const remaining = await json(['auth', 'invites']);
    assert.deepEqual(remaining.invites, []);
    const sessions = await json(['auth', 'sessions']);
    assert.deepEqual(sessions.sessions, []);
    const revoked = await json(['auth', 'logout-all', '--yes']);
    assert.equal(revoked.revoked, 0);
  });

  it('renames passkeys, moves them between people and removes them with their person', async () => {
    const zed = await d.services.people.get('Zed');
    const yan = await d.services.people.create({ name: 'Yan' });
    await d.services.webSessions.addCredential({
      id: 'cli-key',
      userLabel: 'key',
      personId: zed.id,
      publicKey: new Uint8Array([1]),
    });
    const renamed = await json(['auth', 'rename', 'cli-key', 'yubikey']);
    assert.equal(renamed.label, 'yubikey');
    const moved = await ok(['auth', 'move', 'cli-key', 'Yan']);
    assert.match(moved.stdout, /passkey yubikey is Yan's now/);
    const own = await json(['people', 'passkeys', 'Yan']);
    assert.deepEqual(
      own.passkeys.map((/** @type {any} */ passkey) => passkey.label),
      ['yubikey']
    );
    const all = await ok(['auth', 'passkeys']);
    assert.match(all.stdout, /yubikey\s+Yan/);
    const missing = await fails(['auth', 'move', 'cli-key', 'Nobody']);
    assert.match(missing, /not found/);
    await ok(['people', 'rm', 'Yan', '--yes']);
    const gone = await d.services.webSessions.getCredential('cli-key');
    assert.equal(gone, null);
    assert.equal(yan.name, 'Yan');
  });

  it('prints usage and the audit log', async () => {
    const usage = await json(['usage', '--by', 'provider', '--since', '7d']);
    assert.ok(Array.isArray(usage.rows));
    const none = await ok([
      'usage',
      '--since',
      '2001-01-01',
      '--until',
      '2001-01-02',
    ]);
    assert.equal(none.stdout.trim(), 'no usage recorded');
    const limits = await json(['usage', 'limits']);
    assert.ok(Array.isArray(limits.limits));
    const audit = await json(['audit', '--limit', '5']);
    assert.ok(audit.entries.length > 0 && audit.entries.length <= 5);
    const text = await ok(['audit', '--limit', '3']);
    assert.ok(text.stdout.length > 0);
  });

  it('prints the log, oldest first, and as JSON', async () => {
    const page = await json(['logs', '--level', 'debug', '--limit', '5']);
    assert.ok(page.entries.length > 0 && page.entries.length <= 5);
    assert.ok(page.entries.every((/** @type {any} */ entry) => entry.level));

    const text = await ok(['logs', '--category', 'admin', '--limit', '2']);
    assert.match(text.stdout, /NOTICE|WARNING/);
    assert.match(text.stdout, /admin/);

    const none = await ok(['logs', '--search', 'nothing-matches-this']);
    assert.equal(none.stdout.trim(), 'no log entries');

    const bad = await cli(['logs', '--level', 'loud'], { env });
    assert.notEqual(bad.code, 0);
  });

  it('follows new log entries until Ctrl-C', async () => {
    await d.services.eventsLog.append('alert', {
      data: { level: 'error', kind: 'test', text: 'before following' },
    });
    const bus = d.daemon.ctx.events;
    const listening = bus.listenerCount('*');
    let output = '';
    const pending = cli(
      ['logs', '--follow', '--json', '--category', 'alerts', '--limit', '1'],
      {
        env,
        onStdout(text) {
          output += text;
        },
      }
    );

    await waitUntil(() => bus.listenerCount('*') > listening);
    await d.services.eventsLog.append('job.queued', { data: {} });
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: 'while following' },
    });
    try {
      await waitUntil(() => output.includes('while following'), {
        what: 'the live alert on stdout',
      });
    } finally {
      process.emit('SIGINT');
    }

    const result = await pending;
    const lines = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    assert.deepEqual(
      lines.map(line => line.data.text),
      ['before following', 'while following']
    );
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).toSorted(), [
        'actor',
        'at',
        'category',
        'data',
        'id',
        'level',
        'nodeId',
        'severity',
        'source',
        'sourceId',
        'subject',
        'type',
      ]);
      assert.match(line.id, /^e\d+$/);
    }

    const bounded = await cli(['logs', '--follow', '--until', '1h'], { env });
    assert.notEqual(bounded.code, 0);
    assert.match(bounded.stderr, /takes no --until or --before/);
  });
});

describe('errors', () => {
  it("reports unknown commands and bad options with commander's exit codes", async () => {
    const unknown = await cli(['frobnicate'], { env });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown command/);
    const badInt = await cli(['queue', 'ls', '--limit', 'many'], { env });
    assert.notEqual(badInt.code, 0);
    const help = await cli(['queue', '--help'], { env });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: vespiary queue/);
  });

  it('prints each validation problem once', async () => {
    const result = await cli(['usage', '--since', 'yesterday'], { env });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr.split('since must be').length - 1,
      1,
      result.stderr
    );
  });

  it('prints errors as JSON with --json', async () => {
    const result = await cli(['projects', 'show', 'missing', '--json'], {
      env,
    });
    assert.equal(result.code, 1);
    const body = JSON.parse(result.stderr);
    assert.equal(body.error.code, 'E_NOT_FOUND');
  });
});

it('rejects conflicting pretty log modes before opening a stream', async () => {
  for (const flags of [['--setup'], ['--stderr'], ['--json', '--follow']]) {
    const result = await cli(['jobs', 'logs', 'id', '--pretty', ...flags], {
      env,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /--pretty cannot be combined/u);
  }
});

it('displays sub-jobs and follow-ups in jobs tree', async () => {
  await d.services.projects.create({
    name: 'tree',
    sourceKind: 'path',
    source: '/srv/tree',
  });
  const root = await json(['queue', 'add', 'build', '-p', 'tree']);
  const sub = await json([
    'queue',
    'add',
    'check',
    '-p',
    'tree',
    '--parent',
    root.id,
  ]);
  const follow = await json([
    'queue',
    'add',
    'audit',
    '-p',
    'tree',
    '--follow-up-of',
    root.id,
  ]);
  const rows = await json(['jobs', 'tree', root.id]);
  assert.deepEqual(
    rows.map((/** @type {any} */ r) => r.id),
    [root.id, sub.id, follow.id]
  );
});
