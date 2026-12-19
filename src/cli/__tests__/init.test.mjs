import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { parse as parseYaml } from 'yaml';

import { createAuthModule } from '#api/auth/index.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createLogger } from '#core/logger.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli, tempDir } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @param {string} path */
async function modeOf(path) {
  const info = await stat(path);
  return info.mode & 0o777;
}

describe('vespiary init (non-interactive)', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {string} */
  let home;
  /** @type {Record<string, string>} */
  let env;
  /** @type {string[]} */
  let args;

  before(async () => {
    temp = await tempDir('vsp-');
    home = join(temp.dir, 'h');
    await mkdir(join(temp.dir, 'repo'));
    env = {
      HOME: temp.dir,
      OPENAI_KEY: 'sk-init-openai',
      TG_TOKEN: '123:telegram-init-token',
    };
    args = [
      'init',
      '--accept-terms',
      '--non-interactive',
      '--home',
      home,
      '--listen',
      '127.0.0.1:0',
      '--name',
      'Hive',
      '--public-url',
      'https://hive.example.com',
      '--orchestrator',
      'claude:opus',
      '--swarm',
      'codex',
      '--max-jobs',
      '2',
      '--project',
      'web=git://example.com/web.git@main',
      '--project',
      'local=./repo',
      '--owner',
      'Alice',
      '--person',
      'Bob:approver',
      '--account',
      'codex=env:OPENAI_KEY',
      '--account',
      'claude:login',
      '--telegram-token',
      'env:TG_TOKEN',
      '--group',
      'telegram=-1001234567890',
      '--service',
      'none',
      '--json',
    ];
  });

  after(async () => {
    await temp.cleanup();
  });

  it('bootstraps a fresh home from flags alone', async () => {
    const result = await cli(args, { env, cwd: temp.dir });
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    assert.equal(report.home, home);
    assert.equal(report.config, 'created');
    assert.equal(report.masterKey.created, true);
    assert.equal(report.via, 'store');
    assert.equal(report.mode, 'standalone');
    assert.ok(report.migrations.length > 0);
    assert.deepEqual(report.seeded.projects.toSorted(), ['local', 'web']);
    assert.deepEqual(report.seeded.people.toSorted(), ['Alice', 'Bob']);
    assert.equal(report.seeded.accounts.length, 2);
    for (const section of [
      'instance',
      'orchestrator',
      'swarm',
      'dashboard',
      'messaging',
    ]) {
      assert.ok(report.settings.includes(section), section);
    }
    assert.deepEqual(report.channels, ['telegram']);
    assert.equal(report.setupCode, null);
    assert.equal(report.setupCompleted, false);
    assert.equal(report.dashboardUrl, 'https://hive.example.com/');
    assert.ok(
      report.next.some((/** @type {string} */ step) =>
        step.includes('vespiary daemon')
      )
    );
    assert.ok(
      report.next.some((/** @type {string} */ step) =>
        step.includes('vespiary setup-code')
      )
    );
    assert.ok(
      report.next.some((/** @type {string} */ step) =>
        /to run the orchestrator \(\w+\), sign in/.test(step)
      )
    );
    for (const step of report.next) {
      assert.ok(
        !step
          .replaceAll(`VESPIARY_HOME=${home} vespiary`, '')
          .includes('vespiary '),
        step
      );
    }
    assert.doesNotMatch(result.stdout, /sk-init-openai|telegram-init-token/);

    const configText = await readFile(report.configFile, 'utf8');
    const config = parseYaml(configText);
    assert.deepEqual(config.listen, { host: '127.0.0.1', port: 0 });
    const configMode = await modeOf(report.configFile);
    assert.equal(configMode, 0o600);
    const keyMode = await modeOf(report.masterKey.file);
    assert.equal(keyMode, 0o600);
    const nodeId = await readFile(join(home, 'node-id'), 'utf8');
    assert.equal(nodeId.trim(), report.nodeId);
  });

  it('is idempotent', async () => {
    const result = await cli(args, { env, cwd: temp.dir });
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    assert.equal(report.config, 'unchanged');
    assert.equal(report.masterKey.created, false);
    assert.deepEqual(report.migrations, []);
    assert.deepEqual(report.seeded, {
      settings: [],
      projects: [],
      people: [],
      accounts: [],
    });
    assert.deepEqual(report.settings, []);
    assert.deepEqual(report.warnings, []);
  });

  it('keeps settings changed since the first run unless --force', async () => {
    const changed = args.map(arg => (arg === '2' ? '5' : arg));
    const kept = await cli(changed, { env, cwd: temp.dir });
    assert.equal(kept.code, 0, kept.stderr);
    assert.deepEqual(kept.json().settings, []);
    assert.match(kept.json().warnings.join('\n'), /kept as is: swarm/);
    const forced = await cli([...changed, '--force'], { env, cwd: temp.dir });
    assert.ok(forced.json().settings.includes('swarm'));
    const back = await cli([...args, '--force'], { env, cwd: temp.dir });
    assert.ok(back.json().settings.includes('swarm'));
  });

  it('says which existing people, projects and accounts it kept', async () => {
    const changed = args.map(arg =>
      arg === 'Bob:approver' ? 'Bob:member' : arg
    );
    const kept = await cli(changed, { env, cwd: temp.dir });
    assert.equal(kept.code, 0, kept.stderr);
    assert.deepEqual(kept.json().seeded.people, []);
    assert.match(
      kept.json().warnings.join('\n'),
      /kept as is: person Bob \(re-run with --force/
    );
  });

  it('never persists a config that does not load', async () => {
    const original = await readFile(join(home, 'config.yaml'), 'utf8');
    const member = await cli([...args, '--cluster', 'member'], {
      env,
      cwd: temp.dir,
    });
    assert.equal(member.code, 1);
    assert.match(member.stderr, /member needs a shared postgres store/);
    const kept = await readFile(join(home, 'config.yaml'), 'utf8');
    assert.equal(kept, original);
    await assert.rejects(stat(join(home, '.config.yaml.init')));

    const fresh = join(temp.dir, 'm');
    const base = [
      'init',
      '--accept-terms',
      '--non-interactive',
      '--home',
      fresh,
      '--listen',
      '127.0.0.1:0',
      '--json',
    ];
    const failed = await cli([...base, '--cluster', 'member'], {
      env,
      cwd: temp.dir,
    });
    assert.equal(failed.code, 1);
    await assert.rejects(stat(join(fresh, 'config.yaml')));
    const retried = await cli(base, { env, cwd: temp.dir });
    assert.equal(retried.code, 0, retried.stderr);
    assert.equal(retried.json().mode, 'standalone');
  });

  it('starts a node without agents when --capabilities leaves them out', async () => {
    const agentless = join(temp.dir, 'agentless');
    const result = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        agentless,
        '--listen',
        '127.0.0.1:0',
        '--capabilities',
        'none',
        '--json',
      ],
      { env, cwd: temp.dir }
    );
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    const configText = await readFile(report.configFile, 'utf8');
    const config = parseYaml(configText);
    assert.deepEqual(config.cluster.capabilities, []);
    assert.ok(
      report.next.some((/** @type {string} */ step) =>
        step.includes(`nodes capabilities ${report.nodeId} --enable agents`)
      ),
      report.next.join('\n')
    );

    const bad = await cli(
      ['init', '--home', agentless, '--capabilities', 'gpu'],
      { env, cwd: temp.dir }
    );
    assert.equal(bad.code, 1);
    assert.match(
      bad.stderr,
      /capability must be one of agents, runners, files/
    );
  });

  it('leaves a home the daemon starts from, with the seeded data', async () => {
    const daemon = await startDaemon({
      env: { VESPIARY_HOME: home },
      log: createLogger({ level: 'silent' }),
      modules: [createAuthModule()],
      handleSignals: false,
    });
    try {
      const run = (/** @type {string[]} */ more) =>
        cli(more, { env: { VESPIARY_HOME: home }, cwd: temp.dir });
      const projects = await run(['projects', 'ls', '--json']);
      assert.deepEqual(
        projects
          .json()
          .projects.map((/** @type {any} */ project) => project.name)
          .toSorted(),
        ['local', 'web']
      );
      const web = await run(['projects', 'show', 'web', '--json']);
      assert.equal(web.json().defaultBranch, 'main');
      assert.equal(web.json().pushBranches, false);
      const accounts = await run(['accounts', 'ls', '--json']);
      assert.doesNotMatch(accounts.stdout, /sk-init-openai/);
      assert.equal(accounts.json().accounts.length, 2);
      const terms = await run(['terms', '--json']);
      for (const { provider, id } of accounts.json().accounts) {
        const receipt = await daemon.ctx.services.kv.get(
          'integration.terms',
          `${provider}:${id}`
        );
        assert.equal(receipt.version, terms.json()[provider].version);
      }
      const orchestrator = await run([
        'config',
        'get',
        'orchestrator',
        '--json',
      ]);
      assert.equal(orchestrator.json().value.provider, 'claude');
      assert.equal(orchestrator.json().value.model, 'opus');
      const swarm = await run([
        'config',
        'get',
        'swarm.maxConcurrentJobs',
        '--json',
      ]);
      assert.equal(swarm.json().value, 2);
      const dashboard = await run(['config', 'get', 'dashboard', '--json']);
      assert.deepEqual(dashboard.json().value.origins, [
        'https://hive.example.com',
      ]);
      assert.equal(dashboard.json().value.rpId, 'hive.example.com');
      const channel = await run([
        'config',
        'get',
        'messaging.channels.telegram',
        '--json',
      ]);
      assert.equal(channel.json().value.group, '-1001234567890');
      assert.match(channel.json().value.secrets.botToken, /^secret:/);

      const { git } = daemon.ctx.services;
      const account = await git.createAccount({
        label: 'docs',
        host: 'example.com',
        hostType: 'github',
        method: 'token',
        secret: 'test',
      });
      await git.recordAccountCheck(account.id, {
        check: {
          status: 'ok',
          at: Date.now(),
          detail: 'can push',
          missing: [],
          repos: [
            { repo: 'team/docs', ok: true, canWrite: true, detail: 'can push' },
          ],
        },
      });
      const again = await cli(
        [...args, '--project', 'docs=https://example.com/team/docs.git'],
        { env, cwd: temp.dir }
      );
      assert.equal(again.code, 0, again.stderr);
      const report = again.json();
      assert.equal(report.via, 'daemon');
      assert.equal(report.daemonRunning, true);
      assert.deepEqual(report.seeded.projects, ['docs']);
      const docs = await daemon.ctx.services.projects.get('docs');
      assert.equal(docs.pushBranches, true);
      const mapping = await git.getMapping(docs.id);
      assert.equal(mapping?.accountId, account.id);
      assert.deepEqual(report.settings, []);
      assert.deepEqual(report.warnings, []);
      assert.match(report.setupCode.code, /^\w{4}-\w{4}$/);
      assert.ok(
        !report.next.some((/** @type {string} */ step) =>
          step.includes('vespiary daemon')
        )
      );
    } finally {
      await daemon.stop();
    }
  });

  it('overwrites existing entries only with --force', async () => {
    const changed = args.map(arg =>
      arg === 'web=git://example.com/web.git@main'
        ? 'web=git://example.com/web.git@develop'
        : arg
    );
    const plain = await cli(changed, { env, cwd: temp.dir });
    assert.deepEqual(plain.json().seeded.projects, []);
    assert.match(plain.json().warnings.join('\n'), /kept as is: project web/);
    const forced = await cli([...changed, '--force'], { env, cwd: temp.dir });
    assert.equal(forced.code, 0, forced.stderr);
    assert.ok(forced.json().seeded.projects.includes('web'));
  });

  it('reads an init file with seed data and an init mapping', async () => {
    const fileHome = join(temp.dir, 'f');
    const file = join(temp.dir, 'init.yaml');
    await writeFile(
      file,
      [
        `home: ${fileHome}`,
        'listen:',
        '  host: 127.0.0.1',
        '  port: 0',
        'seed:',
        '  settings:',
        '    swarm:',
        '      maxConcurrentJobs: 9',
        '  projects:',
        '    - name: seeded',
        '      sourceKind: git',
        '      source: https://example.com/seeded.git',
        'init:',
        '  nonInteractive: true',
        '  owner:',
        '    name: Carol',
        '    identities:',
        "      telegram: ['42']",
        '',
      ].join('\n')
    );
    const result = await cli(
      ['init', '--accept-terms', '--config', file, '--json'],
      {
        env,
        cwd: temp.dir,
      }
    );
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    assert.equal(report.home, fileHome);
    assert.deepEqual(report.seeded.projects, ['seeded']);
    assert.deepEqual(report.seeded.people, ['Carol']);
    assert.ok(report.seeded.settings.includes('swarm'));
    const configText = await readFile(report.configFile, 'utf8');
    const config = parseYaml(configText);
    assert.equal(config.init, undefined);
    assert.equal(config.seed.projects[0].name, 'seeded');

    const bad = join(temp.dir, 'bad.yaml');
    await writeFile(bad, 'init:\n  service: launchd\n');
    const invalid = await cli(['init', '--config', bad], {
      env,
      cwd: temp.dir,
    });
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /init:/);
  });

  it('rejects inconsistent flags before touching anything', async () => {
    const lonelyToken = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        join(temp.dir, 'x'),
        '--token',
        'env:T',
      ],
      {
        env,
      }
    );
    assert.equal(lonelyToken.code, 1);
    assert.match(lonelyToken.stderr, /--token is only used with --join/);
    const badProject = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        join(temp.dir, 'x'),
        '--project',
        'p=./gone',
      ],
      {
        env,
        cwd: temp.dir,
      }
    );
    assert.equal(badProject.code, 1);
    assert.match(badProject.stderr, /does not exist/);
    const badStore = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        join(temp.dir, 'x'),
        '--store',
        'mysql://x',
      ],
      {
        env,
      }
    );
    assert.equal(badStore.code, 1);
    await assert.rejects(stat(join(temp.dir, 'x', 'config.yaml')));
  });
});

describe('vespiary init --help', () => {
  it('uses a neutral name in its examples', async () => {
    const help = await cli(['init', '--help']);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /--owner alice --swarm/);
  });
});

describe('vespiary init --join', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    temp = await tempDir('vsp-');
  });

  after(async () => {
    await primary.stop();
    await temp.cleanup();
  });

  it('checks the primary and writes a satellite config with the token in a private file', async () => {
    const created = await cli(
      ['tokens', 'create', '--role', 'node', '--label', 'sat', '--json'],
      {
        env: { VESPIARY_SOCKET: primary.socket },
      }
    );
    assert.equal(created.code, 0, created.stderr);
    const { token } = created.json();
    const home = join(temp.dir, 's');
    const result = await cli(
      [
        'init',
        '--accept-terms',
        '--non-interactive',
        '--home',
        home,
        '--listen',
        '127.0.0.1:0',
        '--join',
        `${primary.url}/`,
        '--token',
        'env:NODE_TOKEN',
        '--node-name',
        'sat-1',
        '--labels',
        'gpu',
        '--account',
        'codex=env:OPENAI_KEY',
        '--project',
        'web=https://example.com/web.git@main',
        '--json',
      ],
      {
        env: { HOME: temp.dir, NODE_TOKEN: token, OPENAI_KEY: 'sk-sat' },
      }
    );
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    assert.equal(report.mode, 'satellite');
    assert.deepEqual(report.seeded.settings, []);
    assert.deepEqual(report.seeded.projects, []);
    assert.deepEqual(report.seeded.people, []);
    assert.equal(report.seeded.accounts.length, 1);
    const hint = report.next.find((/** @type {string} */ step) =>
      step.startsWith('satellites take')
    );
    assert.match(hint, /projects, people and channels from the primary/);
    assert.match(hint, /accounts stay on the satellite/);
    assert.equal(report.setupCode, null);
    const configText = await readFile(report.configFile, 'utf8');
    const config = parseYaml(configText);
    assert.equal(config.cluster.mode, 'satellite');
    assert.equal(config.cluster.primaryUrl, primary.url);
    assert.equal(config.cluster.nodeName, 'sat-1');
    assert.deepEqual(config.cluster.labels, ['gpu']);
    assert.equal(config.cluster.nodeToken, `file:${join(home, 'node-token')}`);
    assert.doesNotMatch(configText, new RegExp(token));
    const stored = await readFile(join(home, 'node-token'), 'utf8');
    assert.equal(stored.trim(), token);
    const tokenMode = await modeOf(join(home, 'node-token'));
    assert.equal(tokenMode, 0o600);
  });

  it('refuses tokens without the node role', async () => {
    const created = await cli(
      ['tokens', 'create', '--role', 'observer', '--json'],
      {
        env: { VESPIARY_SOCKET: primary.socket },
      }
    );
    const { token } = created.json();
    const result = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        join(temp.dir, 'o'),
        '--join',
        primary.url,
        '--token',
        '-',
      ],
      { env: { HOME: temp.dir }, stdin: `${token}\n` }
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /role observer/);
    await assert.rejects(stat(join(temp.dir, 'o', 'config.yaml')));
  });
});

it('upgrades and serves with missing or superseded provider receipts', async () => {
  const temp = await tempDir('up-');
  const env = { VESPIARY_HOME: temp.dir, HOME: temp.dir };
  const args = [
    'init',
    '--non-interactive',
    '--service',
    'none',
    '--account',
    'claude:login',
  ];
  /** Start a new daemon over the same store. */
  const start = () =>
    startDaemon({
      env,
      log: createLogger({ level: 'silent' }),
      handleSignals: false,
      modules: [
        createAuthModule(),
        createIntegrationsModule(),
        createProvidersModule(),
      ],
    });
  try {
    const first = await cli([...args, '--listen', '127.0.0.1:0'], { env });
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Terms review needed/);
    for (const version of [undefined, 'old']) {
      const upgrade = await cli(args, { env });
      assert.equal(upgrade.code, 0, upgrade.stderr);
      assert.match(upgrade.stdout, /waiting for terms acknowledgement/);
      assert.doesNotMatch(upgrade.stderr, /terms/i);
      const replay = await cli([...args, '--accept-terms'], { env });
      assert.equal(replay.code, 0, replay.stderr);
      assert.match(replay.stdout, /Terms review needed/);
      const daemon = await start();
      try {
        const { services } = daemon.ctx;
        const [account] = await services.accounts.list({ provider: 'claude' });
        assert.ok(account);
        const key = `claude:${account.id}`;
        const online = await cli([...args, '--account', 'codex:login'], {
          env,
        });
        assert.equal(online.code, 0, online.stderr);
        assert.match(online.stdout, /Terms review needed/);
        const status = await cli(['status', '--json'], { env });
        assert.equal(status.code, 0, status.stderr);
        const receipt = await services.kv.get('integration.terms', key);
        assert.equal(receipt?.version, version);
        const login = await cli(['accounts', 'login', account.id], { env });
        assert.equal(login.code, 1);
        assert.match(login.stderr, /Terms review needed/);
        const accept = await cli(
          ['integrations', 'accept', `agent:${account.id}`, '--accept-terms'],
          { env }
        );
        assert.equal(accept.code, 0, accept.stderr);
        const current = await services.kv.get('integration.terms', key);
        assert.ok(current.version);
        await services.kv.set('integration.terms', key, {
          ...current,
          version: 'old',
        });
      } finally {
        await daemon.stop();
      }
    }
  } finally {
    await temp.cleanup();
  }
});
