import assert from 'node:assert/strict';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { parse as parseYaml } from 'yaml';

import { createAuthModule } from '#api/auth/index.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets, parseMasterKey } from '#core/secrets.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { validateProviderRoles } from '#providers/roles.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { openStore } from '#store/index.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { testDaemonSocket } from '#test/daemon-home.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { readText } from '#test/repo.mjs';
import { socketPath } from '#test/socket.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli, fakeBin, tempDir } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Module } from '#src/types.d.ts' */
/** @import { Daemon } from '#src/types.d.ts' */

/**
 * @param {string} path
 * @returns {Promise<number>}
 */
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

  it('requires explicit consent before seeding integrations', async () => {
    const result = await cli(
      args.filter(arg => arg !== '--accept-terms'),
      { env, cwd: temp.dir }
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--accept-terms/);
  });

  it('initializes with the documented unattended consent', async t => {
    const cliDoc = await readText('docs/cli.md');
    const quickstart = await readText('docs/getting-started.md');
    const examples = [
      ['quickstart flags', quickstart, '--non-interactive'],
      ['CLI reference flags', cliDoc, '--non-interactive'],
      ['CLI reference init file', cliDoc, '--config init.yaml'],
    ];
    const initYaml = /```yaml\n(init:\n[\s\S]*?)```/.exec(cliDoc)?.[1];
    assert.ok(initYaml);
    for (const [label, doc, prefix] of examples) {
      await t.test(label, async () => {
        const command = doc
          .replaceAll('\\\n', ' ')
          .split('\n')
          .find(line => line.startsWith(`vespiary init ${prefix}`));
        assert.ok(command);
        const dir = await tempDir('vsp-example-');
        try {
          const flags = command
            .replaceAll(/ --(?:install-agents|service) \S+/g, '')
            .trim()
            .split(/\s+/)
            .slice(1);
          if (flags.includes('--config')) {
            await writeFile(
              join(dir.dir, 'init.yaml'),
              `${initYaml}seed:\n  accounts:\n    - {provider: codex, label: example, authKind: api_key, secret: env:OPENAI_API_KEY}\n`
            );
          }
          const result = await cli(
            [
              ...flags,
              '--install-agents',
              'none',
              '--service',
              'none',
              '--json',
            ],
            {
              cwd: dir.dir,
              env: {
                HOME: dir.dir,
                OPENAI_API_KEY: 'example-codex-key',
                CLAUDE_CODE_OAUTH_TOKEN: 'example-claude-oauth-token',
                TELEGRAM_BOT_TOKEN: '123:example-telegram-token',
              },
            }
          );
          assert.equal(result.code, 0, result.stderr);
          assert.ok(result.json().seeded.accounts.length > 0);
        } finally {
          await dir.cleanup();
        }
      });
    }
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
        /starts the orchestrator \(\w+\) right away/.test(step)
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

  it('reuses reviews from --home on an unattended update', async () => {
    const result = await cli(
      args.filter(arg => arg !== '--accept-terms'),
      { env: { ...env, VESPIARY_HOME: temp.dir }, cwd: temp.dir }
    );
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

  it('does not use the caller’s reviews for a fresh target', async () => {
    const result = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        join(temp.dir, 'fresh'),
        '--account',
        'claude:login',
      ],
      { env: { ...env, VESPIARY_HOME: home } }
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Claude Code.*Acknowledge with --accept-terms/);
  });

  it('defers an agent with changed terms to the dashboard without accepting', async t => {
    const bin = await fakeBin(temp.dir, {
      npm: 'exit 0',
      claude: 'echo 1.0.0',
    });
    const target = await startTestDaemon({ modules: [createAuthModule()] });
    t.after(() => target.stop());
    await target.services.kv.set('integration.terms', 'claude:install', {
      version: 'previous',
    });
    const result = await cli(
      [
        'init',
        '--home',
        target.home,
        '--install-agents',
        'claude',
        '--service',
        'none',
        '--non-interactive',
        '--json',
      ],
      { env: { ...env, PATH: `${bin}:${SYSTEM_PATH}` } }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Claude Code terms changed.*dashboard/);
    assert.equal(result.json().agents[0].agent, 'claude');
    const receipt = await target.services.kv.get(
      'integration.terms',
      'claude:install'
    );
    assert.equal(receipt.version, 'previous');
  });

  it('requires consent for the first install of an agent on an existing home', async t => {
    const bin = await fakeBin(join(temp.dir, 'first'), { npm: 'exit 0' });
    const target = await startTestDaemon({
      modules: [createAuthModule(), createIntegrationsModule()],
    });
    t.after(() => target.stop());
    // Only the fake tools: this computer may have the real CLI.
    const local = { HOME: join(temp.dir, 'first'), PATH: bin };
    const init = [
      'init',
      '--home',
      target.home,
      '--install-agents',
      'codex',
      '--service',
      'none',
      '--non-interactive',
    ];
    const install = ['install', 'agents', 'codex', '--home', target.home];
    for (const command of [init, install]) {
      const refused = await cli(command, { env: local });
      assert.equal(refused.code, 1);
      assert.match(
        refused.stderr,
        /OpenAI Codex.*Acknowledge with --accept-terms/
      );
      assert.doesNotMatch(refused.stderr, /terms changed/);
    }

    await fakeBin(join(temp.dir, 'first'), { codex: 'echo 1.0.0' });
    const upgraded = await cli(install, { env: local });
    assert.equal(upgraded.code, 0, upgraded.stderr);
    assert.match(upgraded.stderr, /OpenAI Codex terms changed/);
  });

  it('requires consent for another local model while the daemon runs', async t => {
    const target = await startTestDaemon({
      modules: [createAuthModule(), createIntegrationsModule()],
    });
    t.after(() => target.stop());
    const file = join(temp.dir, 'models.yaml');
    /**
     * @param {string} model @param {string[]} flags
     * @returns {Promise<CliResult>}
     */
    const apply = async (model, ...flags) => {
      await writeFile(
        file,
        `seed:\n  settings:\n    providers:\n      ollama:\n        model: ${model}\n`
      );
      const result = await cli(
        [
          'init',
          '--config',
          file,
          '--home',
          target.home,
          '--service',
          'none',
          '--non-interactive',
          ...flags,
        ],
        { env }
      );
      return result;
    };
    const first = await apply('alpha', '--force', '--accept-terms');
    assert.equal(first.code, 0, first.stderr);
    const replayed = await apply('alpha', '--force');
    assert.equal(replayed.code, 0, replayed.stderr);
    const refused = await apply('beta', '--force');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Ollama.*Acknowledge with --accept-terms/);
    const kept = await apply('beta');
    assert.equal(kept.code, 0, kept.stderr);
    const accepted = await apply('beta', '--force', '--accept-terms');
    assert.equal(accepted.code, 0, accepted.stderr);
    const providers = await target.services.settings.get('providers');
    assert.equal(providers.ollama.model, 'beta');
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

  it('starts no new installation with a database others can read', async () => {
    const open = 'postgres://vespiary:hush@db.invalid/vespiary';
    const fresh = join(temp.dir, 'exposed');
    /**
     * @param {string} url - The store
     * @returns {Promise<CliResult>} What init said
     */
    const start = url =>
      cli(['init', '--non-interactive', '--home', fresh, '--store', url], {
        env,
        cwd: temp.dir,
      });

    const refused = await start(open);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /not encrypted.*sslmode=disable/);
    assert.doesNotMatch(refused.stderr, /hush/);
    await assert.rejects(stat(join(fresh, 'config.yaml')));

    const accepted = await start(`${open}?sslmode=disable`);
    assert.match(accepted.stderr, /ENOTFOUND|EAI_AGAIN/);
    // Now it exists, and only the daemon and doctor speak of it.
    const existing = await start(open);
    assert.match(existing.stderr, /ENOTFOUND|EAI_AGAIN/);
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

  it('records a master key that it made beside old private chats', async () => {
    const lost = join(temp.dir, 'lost-key');
    const run = () =>
      cli(
        [
          'init',
          '--non-interactive',
          '--home',
          lost,
          '--listen',
          '127.0.0.1:0',
          '--capabilities',
          'none',
          '--json',
        ],
        { env, cwd: temp.dir }
      );
    const marks = async () => {
      const store = openStore({
        driver: 'sqlite',
        url: join(lost, 'vespiary.db'),
      });
      try {
        const rows = await store.all(
          "SELECT key FROM kv WHERE namespace = 'private-text' ORDER BY key"
        );
        return rows.map(row => row.key);
      } finally {
        await store.close();
      }
    };
    const first = await run();
    assert.equal(first.code, 0, first.stderr);
    const none = await marks();
    // A database just made needs no rewrite to erase old text.
    assert.deepEqual(none, ['wiped']);
    const { masterKey } = first.json();
    const store = openStore({
      driver: 'sqlite',
      url: join(lost, 'vespiary.db'),
    });
    await store.run(
      `INSERT INTO requests (id, title, text, source, chat_kind, from_label, status, created_at, updated_at)
       VALUES ('r_old', 'Private chat', 'of before', 'chat', 'dm', 'Ana', 'closed', 1, 1)`
    );
    await store.close();
    await rm(masterKey.file);

    const second = await run();

    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.json().masterKey.created, true);
    const key = await readFile(masterKey.file);
    const made = createSecrets(parseMasterKey(key));
    const recorded = await marks();
    assert.deepEqual(recorded, [`made:${made.keyId}`, 'wiped']);
  });

  it('leaves a home the daemon starts from, with the seeded data', async () => {
    await using socket = await testDaemonSocket(home, socketPath(home));
    const daemonEnv = { VESPIARY_HOME: home, VESPIARY_SOCKET: socket.path };
    const daemon = await startDaemon({
      env: daemonEnv,
      log: createLogger({ level: 'silent' }),
      modules: [createAuthModule()],
      handleSignals: false,
    });
    try {
      const run = (/** @type {string[]} */ more) =>
        cli(more, { env: daemonEnv, cwd: temp.dir });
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
        [
          ...args.filter(arg => arg !== '--accept-terms'),
          '--project',
          'docs=https://example.com/team/docs.git',
        ],
        { env: { ...env, ...daemonEnv }, cwd: temp.dir }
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
        '--account',
        'perplexity=env:PERPLEXITY_KEY',
        '--project',
        'web=https://example.com/web.git@main',
        '--json',
      ],
      {
        env: {
          HOME: temp.dir,
          NODE_TOKEN: token,
          OPENAI_KEY: 'sk-sat',
          PERPLEXITY_KEY: 'synthetic-provider-key',
        },
      }
    );
    assert.equal(result.code, 0, result.stderr);
    const report = result.json();
    assert.equal(report.mode, 'satellite');
    assert.deepEqual(report.seeded.settings, []);
    assert.deepEqual(report.seeded.projects, []);
    assert.deepEqual(report.seeded.people, []);
    assert.equal(report.seeded.accounts.length, 2);
    assert.deepEqual(report.settings, ['providers'], 'its key turns it on');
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

  it('swaps the code of nodes add, so the machine has it nowhere and joins without it', async () => {
    const primaryEnv = { VESPIARY_SOCKET: primary.socket };
    const added = await cli(['nodes', 'add', 'sat-2', '--json'], {
      env: primaryEnv,
    });
    assert.equal(added.code, 0, added.stderr);
    const code = added.json().token.token;
    // Still set when the daemon starts, as after an `export`.
    const [variable = ''] = added.json().command.split('=');
    const pasted = { [variable]: code };
    const home = join(temp.dir, 'c');
    await mkdir(home, { mode: 0o700 });
    await using socket = await testDaemonSocket(home, socketPath(home));
    const daemonEnv = { VESPIARY_HOME: home, VESPIARY_SOCKET: socket.path };
    const init = (value = code) =>
      cli(
        [
          'init',
          '--accept-terms',
          '--non-interactive',
          '--home',
          home,
          '--listen',
          '127.0.0.1:0',
          '--join',
          primary.url,
          '--code',
          `env:${variable}`,
        ],
        {
          env: {
            HOME: temp.dir,
            VESPIARY_SOCKET: socket.path,
            [variable]: value,
          },
        }
      );
    /**
     * @param {Module[]} modules
     * @returns {Promise<Daemon>} The started daemon.
     */
    const start = modules =>
      startDaemon({
        env: { ...daemonEnv, ...pasted },
        log: createLogger({ level: 'silent' }),
        modules,
        handleSignals: false,
      });
    const tokenFile = join(home, 'node-token');

    const first = await init();
    assert.equal(first.code, 0, first.stderr);
    assert.doesNotMatch(first.stderr, /restart the daemon/);
    const lost = await readFile(tokenFile, 'utf8');
    // A daemon that runs but has not joined, as when the primary is away.
    const waiting = await start([]);
    const second = await init();
    const token = await readFile(tokenFile, 'utf8');
    const same = await init(token.trim());
    await waiting.stop();
    assert.equal(second.code, 0, second.stderr);
    assert.match(
      second.stderr,
      /restart the daemon within 24 hours so it uses the new token/
    );
    assert.equal(same.code, 0, same.stderr);
    assert.doesNotMatch(same.stderr, /restart the daemon/);
    assert.equal(new Set([code, lost.trim(), token.trim()]).size, 3);

    for (const output of [first, second]) {
      const shown = output.stdout + output.stderr;
      for (const secret of [code, lost.trim(), token.trim()]) {
        assert.ok(!shown.includes(secret));
      }
    }
    const entries = await readdir(home, {
      recursive: true,
      withFileTypes: true,
    });
    const files = entries.filter(entry => entry.isFile());
    assert.ok(files.length > 1);
    for (const file of files) {
      const text = await readFile(join(file.parentPath, file.name), 'latin1');
      assert.ok(!text.includes(code), file.name);
    }

    const satellite = await start([createClusterModule()]);
    try {
      const { nodeId } = satellite.ctx;
      await waitUntil(async () => {
        const nodes = await primary.services.nodes.list();
        return nodes.some(node => node.id === nodeId);
      });
    } finally {
      await satellite.stop();
    }

    const third = await init();
    assert.equal(third.code, 1);
    assert.match(third.stderr, /joins one machine and stops after 24 hours/);
    assert.match(third.stderr, /already joined, run `init` without `--join`/);
    const kept = await readFile(tokenFile, 'utf8');
    assert.equal(kept, token, 'the machine keeps its token');
    const own = await primary.services.tokens.verify(token.trim());
    assert.equal(own?.label, 'sat-2', 'and it is the one that joined');
  });

  it('refuses tokens without the node role', async () => {
    await primary.services.people.create({ name: 'Olga', roles: ['owner'] });
    const created = await cli(
      ['tokens', 'create', '--allow', 'none', '--json'],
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

for (const role of ['orchestrator', 'swarm']) {
  it(`opts in to Perplexity when init explicitly selects the ${role} role`, async () => {
    const temp = await tempDir('vsp-perplexity-');
    try {
      const home = join(temp.dir, 'home');
      const result = await cli(
        [
          'init',
          '--home',
          home,
          '--accept-terms',
          '--non-interactive',
          '--service',
          'none',
          '--listen',
          '127.0.0.1:0',
          '--account',
          'perplexity=env:TEST_PROVIDER_KEY',
          `--${role}`,
          'perplexity:anthropic/claude-sonnet-5',
          '--json',
        ],
        {
          env: { HOME: temp.dir, TEST_PROVIDER_KEY: 'synthetic-provider-key' },
        }
      );
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.json().settings.includes('providers'));
    } finally {
      await temp.cleanup();
    }
  });
}

for (const role of /** @type {const} */ (['orchestrator', 'swarm'])) {
  for (const roleFirst of [true, false]) {
    it(`seeds a Perplexity ${role} with the provider ${roleFirst ? 'last' : 'first'}`, async t => {
      const daemon = await startTestDaemon();
      t.after(() => daemon.stop());
      const { settings } = daemon.services;
      settings.registerValidator((section, _value, all) =>
        validateProviderRoles(section, all)
      );
      const selection = {
        [role]: { provider: 'perplexity', model: 'anthropic/claude-sonnet-5' },
      };
      const enable = { providers: { perplexity: { enabled: true } } };
      const imported = await cli(['config', 'import', '-', '--json'], {
        env: { VESPIARY_SOCKET: daemon.socket },
        stdin: JSON.stringify({
          settings: roleFirst
            ? { ...selection, ...enable }
            : { ...enable, ...selection },
        }),
      });
      assert.equal(imported.code, 0, imported.stderr);
      const result = await settings.getAll();
      assert.equal(result.providers.perplexity.enabled, true);
      assert.equal(result[role].provider, 'perplexity');
    });
  }
}
