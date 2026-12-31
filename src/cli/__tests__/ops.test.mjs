import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createExecutorModule } from '#executor/index.mjs';
import { createJanitorModule } from '#janitor/schedule.mjs';
import { createMetricsModule } from '#metrics/index.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { createSecurityModule } from '#security/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { requiresSshKeygen } from '#test/host.mjs';
import {
  CLAUDE_BIN,
  debianHost,
  fakeSystem,
} from '#updates/__tests__/fake-system.mjs';
import { createUpdatesModule } from '#updates/index.mjs';
import { listedUpdate } from '#updates/versions.mjs';

import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { Module } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Awaited<ReturnType<typeof tempDir>>} */
let scratch;

/**
 * @param {string[]} args
 * @returns {Promise<any>}
 */
async function json(args) {
  const result = await cli(
    args.includes('--json') ? args : [...args, '--json'],
    {
      env: { VESPIARY_SOCKET: d.socket },
      cwd: d.home,
    }
  );
  assert.equal(result.code, 0, `vespiary ${args.join(' ')}\n${result.stderr}`);
  return result.json();
}

/**
 * Routes of modules that would spawn or sample when started.
 * @returns {Pick<Module, 'name' | 'routes' | 'rootRoutes'>}
 */
const routesOnly = (/** @type {Module} */ module) => ({
  name: module.name,
  routes: module.routes,
  rootRoutes: module.rootRoutes,
});

before(async () => {
  scratch = await tempDir();
  d = await startTestDaemon({
    modules: [
      createProvidersModule(),
      createSecurityModule(),
      createJanitorModule(),
      createUpdatesModule({
        // The seed points claude at /nonexistent/claude; the fake finds it.
        deps: fakeSystem({
          ...debianHost(),
          bins: { ...debianHost().bins, '/nonexistent/claude': CLAUDE_BIN },
          installedVersion: '2.0.0',
        }),
        scanIntervalMs: 0,
      }),
      routesOnly(createMetricsModule()),
      routesOnly(createExecutorModule()),
    ],
    seed: {
      projects: [],
      people: [],
      accounts: [],
      settings: {
        executor: { signing: { socket: join(scratch.dir, 'missing.sock') } },
        providers: {
          claude: { command: '/nonexistent/claude' },
          codex: { command: '/nonexistent/codex' },
          opencode: { command: '/nonexistent/opencode' },
          grok: { command: '/nonexistent/grok', via: 'cli' },
        },
      },
    },
  });
});

after(async () => {
  await d.stop();
  await scratch.cleanup();
});

describe('node and provider views', () => {
  it('lists providers with install state and role verdicts', async () => {
    const body = await json(['providers', '--refresh']);
    assert.deepEqual(
      body.providers.map((/** @type {any} */ provider) => provider.id),
      [
        'claude',
        'codex',
        'opencode',
        'grok',
        'copilot',
        'perplexity',
        'ollama',
        'mlx',
      ]
    );
    const claude = body.providers[0];
    assert.equal(claude.detected.installed, false);
    const perplexity = await json(['providers', 'show', 'perplexity']);
    assert.equal(perplexity.enabled, false);
    assert.match(perplexity.roles.orchestrator, /Perplexity is disabled/i);
    assert.equal(body.node.id, d.daemon.ctx.nodeId);
    const table = await cli(['providers'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(table.code, 0, table.stderr);
    assert.match(
      table.stdout,
      /Agent CLIs on node .+\), capacity \d+ \(swarm\.maxConcurrentJobs\)/
    );
  });

  it('shows the executor and the metrics overview', async () => {
    const executor = await json(['executor']);
    assert.equal(executor.running, false);
    const overview = await json(['metrics']);
    assert.equal(overview.nodeId, d.daemon.ctx.nodeId);
    const text = await cli(['metrics', '--prometheus'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^vespiary_info\{/m);
  });

  it('sets provider env variables and extra arguments', async () => {
    await json([
      'config',
      'set',
      'providers.codex.env.HTTPS_PROXY',
      'http://proxy:3128',
    ]);
    // Values that start with a dash are given as JSON, or after `--`.
    await json([
      'config',
      'set',
      'providers.codex.extraArgs',
      '["--search","-c","model_reasoning_effort=high"]',
    ]);
    await json([
      'config',
      'set',
      '--json',
      'providers.claude.extraArgs',
      '--',
      '--verbose',
    ]);
    const claude = await json(['config', 'get', 'providers.claude.extraArgs']);
    assert.deepEqual(claude.value, ['--verbose']);
    const entry = await json(['config', 'get', 'providers.codex']);
    assert.deepEqual(entry.value.env, { HTTPS_PROXY: 'http://proxy:3128' });
    assert.deepEqual(entry.value.extraArgs, [
      '--search',
      '-c',
      'model_reasoning_effort=high',
    ]);
  });

  it('prints the login command of a CLI-login account', async () => {
    const account = await json([
      'accounts',
      'add',
      '--accept-terms',
      'codex',
      '--cli-login',
    ]);
    assert.equal(account.login.home, join(d.home, 'accounts', account.id));
    assert.equal(
      account.login.command,
      `CODEX_HOME=${account.login.home} /nonexistent/codex login`
    );
    const again = await json(['accounts', 'login', account.id, '--print']);
    assert.equal(again.command, account.login.command);
    assert.equal(again.flows[0].command, `${again.command} --device-auth`);
    const keyed = await cli(
      ['accounts', 'add', '--accept-terms', 'perplexity', '--api-key', '-'],
      {
        env: { VESPIARY_SOCKET: d.socket },
        stdin: 'pplx-test\n',
      }
    );
    assert.equal(keyed.code, 0, keyed.stderr);
    const turnOn = 'vespiary config set providers.perplexity.enabled true';
    assert.ok(keyed.stderr.includes(turnOn), keyed.stderr);
    const refused = await cli(['accounts', 'login', 'perplexity/default'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /API key/);
  });
});

describe('security, signer, janitor and MCP', () => {
  it('dry-runs the command gate and reads its rules', async () => {
    const rules = await json(['security', 'rules']);
    assert.ok(rules.config && rules.rules);
    // Options go before the command: everything after its first word belongs to
    // the command.
    const verdict = await json([
      'security',
      'check',
      '--json',
      'cat',
      '/home/x/.ssh/id_ed25519',
    ]);
    assert.equal(verdict.decision, 'deny');
    const harmless = await cli(['security', 'check', 'ls', '-la'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(harmless.code, 0, harmless.stderr);
    assert.match(harmless.stdout, /^allow/);
    const log = await json(['security', 'log', '-n', '5']);
    assert.deepEqual(log.entries, []);
  });

  it('reports the disabled signer', async () => {
    await d.services.settings.update('executor', {
      signing: { socket: join(d.home, 'absent.sock') },
    });
    const status = await json(['signer', 'status']);
    assert.equal(status.enabled, false);
    assert.equal(status.reachable, false);
  });

  it('prepares a signing key', { skip: requiresSshKeygen() }, async () => {
    const setup = await json([
      'signer',
      'setup',
      '--key-dir',
      join(scratch.dir, 'keys'),
      '--email',
      'bot@example.com',
    ]);
    assert.match(setup.publicKey, /^ssh-ed25519 /);
    assert.match(
      setup.allowedSigners,
      /^bot@example\.com namespaces="git" ssh-ed25519 /
    );
    assert.equal(setup.unit, null);
  });

  it('requires a public key while signing is enabled', async () => {
    const publicKey =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI signer';
    const configured = await json([
      'config',
      'set',
      'executor.signing.publicKey',
      publicKey,
    ]);
    assert.equal(configured.value, publicKey);
    await json(['config', 'set', 'executor.signing.enabled', 'on']);
    const refused = await cli(
      ['config', 'set', 'executor.signing.publicKey', 'null'],
      {
        env: { VESPIARY_SOCKET: d.socket },
      }
    );
    assert.notEqual(refused.code, 0, 'signing cannot be on without a key');
  });

  it('asks before turning Codex runners off while an instance runs', async () => {
    await json(['config', 'set', 'runners.codex.enabled', 'true']);
    const pool = await d.services.runners.addPool({
      node: d.daemon.ctx.nodeId,
      kind: 'codex',
      name: 'codex-guard',
      instances: 1,
    });

    await d.services.runners.recordStatus(
      pool.id,
      { state: 'running', busy: 0 },
      [{ n: 1, status: { state: 'running' } }]
    );

    const refused = await cli(
      ['config', 'set', 'runners.codex.enabled', 'false'],
      { env: { VESPIARY_SOCKET: d.socket } }
    );

    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /turns running on 1 of them end/);
    assert.match(refused.stderr, /--yes/);

    const forced = await json([
      'config',
      'set',
      'runners.codex.enabled',
      'false',
      '--yes',
    ]);

    assert.equal(forced.value, false);
    await d.services.runners.recordStatus(
      pool.id,
      { state: 'stopped', busy: 0 },
      [{ n: 1, status: { state: 'stopped' } }]
    );
    await d.services.runners.removePool(pool.id);
  });

  it('runs the janitor as a dry run and keeps the report', async () => {
    const run = await json(['janitor', 'run']);
    assert.equal(run.report.apply, false);
    const report = await json(['janitor', 'report']);
    assert.equal(report.report.at, run.report.at);
    const self = d.daemon.ctx.nodeId;
    const named = await json(['janitor', 'report', '--node', self]);
    assert.equal(named.report.at, run.report.at, '--node names this node');
    const { name } = await d.services.nodes.get(self);
    const byName = await json(['janitor', 'report', '--node', name]);
    assert.equal(byName.report.at, run.report.at, 'or its name');
    const gone = await cli(['janitor', 'run', '--node', 'n_nosuchnode'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(gone.code, 0);
    assert.match(gone.stderr, /n_nosuchnode/);
  });

  it('leaves the name to the satellite when nodes add has no name', async () => {
    const added = await json(['nodes', 'add']);
    assert.doesNotMatch(added.command, /--node-name/);
    assert.match(added.token.label, /^node-[0-9a-f]{8}$/);
  });

  it('adds a node: a node token and the command that joins it, once', async () => {
    const added = await cli(
      [
        'nodes',
        'add',
        'gpu-box',
        '--capabilities',
        'agents,files',
        '--ttl',
        '7d',
        '--join-url',
        'https://vespiary.example.com',
      ],
      { env: { VESPIARY_SOCKET: d.socket } }
    );
    assert.equal(added.code, 0, added.stderr);
    const command = added.stdout.trim().split(' \\\n  ');
    assert.match(String(command[0]), /^VESPIARY_JOIN_CODE=vsp_\S+$/);
    assert.deepEqual(command.slice(1), [
      'vespiary init',
      '--join https://vespiary.example.com',
      '--token env:VESPIARY_JOIN_CODE',
      '--node-name gpu-box',
      '--capabilities agents,files',
    ]);
    assert.match(
      added.stderr,
      /run this on one new machine \(ends in \w+\); token t_\w+ is not shown again/
    );
    const tokens = await json(['tokens', 'ls']);
    const created = tokens.tokens.find(
      (/** @type {any} */ token) => token.label === 'gpu-box'
    );
    assert.equal(created.role, 'node');
    assert.ok(created.expiresAt > Date.now());
    assert.ok(created.expiresAt <= Date.now() + 86_400_000, 'not 7 days');
    const local = await cli(['nodes', 'add', 'laptop'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(local.code, 0, local.stderr);
    assert.match(local.stderr, /only reaches this primary from this machine/);
  });

  it('checks for updates, lists them and refuses a system package', async () => {
    const check = await json(['updates', 'check']);
    assert.equal(check.queued, false);
    const listed = await json(['updates', 'ls']);
    const items = listed.nodes[0].report.items;
    const claude = items.find(
      (/** @type {any} */ item) => item.id === 'agent:claude'
    );
    assert.equal(claude.state, 'outdated');
    const human = await cli(['updates', 'ls'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.match(human.stdout, /vespiary updates apply agent:claude/);
    assert.match(
      human.stdout,
      /^system:tmux\s.*apt-get install -y tmux$/m,
      'a tool Vespiary needs, with its install command'
    );
    const current = items.filter(
      (/** @type {any} */ item) => !listedUpdate(item)
    );
    assert.ok(current.length > 0, 'the fake host has something up to date');
    for (const item of current) {
      assert.doesNotMatch(human.stdout, new RegExp(`^${item.id}\\s`, 'm'));
    }
    const all = await cli(['updates', 'ls', '--all'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    for (const item of items) {
      assert.match(all.stdout, new RegExp(`^${item.id}\\s`, 'm'));
    }
    const security = await cli(['updates', 'ls', '--security'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(security.code, 0, security.stderr);
    assert.match(security.stdout, /no known security advisories/);
    assert.match(
      `${security.stdout}${security.stderr}`,
      /could not check security advisories: api\.osv\.dev/,
      'an offline lookup says so instead of failing'
    );
    const securityJson = await json(['updates', 'ls', '--security']);
    assert.deepEqual(
      securityJson.nodes[0].report.items,
      [],
      '--json keeps only components with advisories'
    );
    const both = await cli(['updates', 'ls', '--security', '--all'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(both.code, 0);
    assert.match(both.stderr, /cannot be used with option '--all'/);
    const refused = await cli(['updates', 'apply', 'system:git', '--yes'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /apt-get/);
    const bare = await cli(['updates', 'apply', 'git', '--yes'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(bare.code, 0);
    assert.match(bare.stderr, /apt-get/, 'git means system:git');
    assert.match(human.stdout, /^system packages: git 1:2\.47\.2-0\.1 -> /m);
    assert.match(human.stdout, /sudo vespiary install system-updates/);
    const system = await cli(['updates', 'apply', 'system', '--yes'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(system.code, 0);
    assert.match(
      system.stderr,
      /system update helper is not installed/,
      'system means the system packages'
    );
    const unconfirmed = await cli(['updates', 'apply', 'claude'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.notEqual(unconfirmed.code, 0, 'no terminal and no --yes');
    await d.services.kv.set('integration.terms', 'claude:install', {
      version: 'previous',
    });
    const stale = await cli(
      ['updates', 'apply', 'claude', '--yes', '--home', d.home, '--json'],
      { env: { VESPIARY_HOME: `${d.home}/other` } }
    );
    assert.equal(stale.code, 0, stale.stderr);
    assert.equal(stale.json().request.target, 'agent:claude');
    const receipt = await d.services.kv.get(
      'integration.terms',
      'claude:install'
    );
    assert.equal(receipt.version, 'previous');
  });

  it('lists the MCP tools a role can call', async () => {
    const observer = await json(['mcp', 'tools', '--role', 'observer']);
    const names = new Set(
      observer.tools.map((/** @type {any} */ tool) => tool.name)
    );
    assert.ok(names.has('get_status'));
    assert.ok(!names.has('queue_enqueue'));
    const orchestrator = await json(['mcp', 'tools', '--role', 'orchestrator']);
    assert.ok(
      orchestrator.tools.some(
        (/** @type {any} */ tool) => tool.name === 'queue_enqueue'
      )
    );
  });
});
