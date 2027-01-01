import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { createProvidersModule } from '#providers/index.mjs';
import { StoreAway } from '#store/errors.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
/** @import { Check } from '../types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
import { withStore } from '#test/sessions.mjs';

import {
  agentCheck,
  agentChecks,
  providerRoles,
  reportedAgentChecks,
} from '../doctor/agents.mjs';
import { resolveEnvironment } from '../doctor/daemon-environment.mjs';
import {
  daemonChecks,
  searchIndexCheck,
  storeFilesCheck,
} from '../doctor/daemon.mjs';
import { gateCheck } from '../doctor/environment.mjs';
import { runtimeChecks } from '../doctor/runtime.mjs';
import { webauthnCheck } from '../doctor/webauthn.mjs';
import { reportFailure } from '../index.mjs';
import { parseSse } from '../sse.mjs';
import { cli, fakeBin, tempDir } from './fixtures/cli.mjs';

const listen = { host: '127.0.0.1', port: 7700 };
/**
 * @param {string | null} rpId
 * @param {string[]} origins
 * @param {string | null} [publicUrl]
 * @returns {{ dashboard: { rpId: string | null; origins: string[]; }; instance: { publicUrl: string | null; }; }}
 */
const settings = (rpId, origins, publicUrl = null) => ({
  dashboard: { rpId, origins },
  instance: { publicUrl },
});

describe('doctor checks', () => {
  it('reports unsafe hook storage before the first session can launch', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
    const bin = join(home.path, 'bin');
    await mkdir(bin);
    await chmod(bin, 0o770);
    const check = await gateCheck(home.path);
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /Unsafe hook path .*bin/);
  });

  it('reports a gate hook that cannot start', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
    const dir = join(home.path, 'orchestrator', '.vespiary');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'orchestrator-claude-settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [
                { command: '/missing-node /stale gate', onFailure: 'block' },
              ],
            },
          ],
        },
      })
    );
    const check = await gateCheck(home.path);
    assert.equal(check.status, 'fail');
    assert.match(
      check.detail,
      /ENOENT.*missing-node.*vespiary orchestrator restart/
    );
  });

  it('leaves out a job whose agent has ended meanwhile', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
    const dir = join(home.path, 'jobs', 'j_1');
    const states = join(home.path, 'executor');
    await mkdir(dir, { recursive: true });
    await mkdir(states);
    await writeFile(
      join(states, 'j_1.json'),
      JSON.stringify({
        phase: 'launched',
        attempt: 'a',
        job: { provider: 'claude' },
      })
    );
    const running = await gateCheck(home.path);
    assert.equal(running.status, 'fail');
    assert.match(running.detail, /Missing or invalid settings/);

    await writeFile(join(dir, 'status.json'), '{}');
    const ended = await gateCheck(home.path);
    assert.equal(ended.status, 'ok', ended.detail);

    await writeFile(join(dir, 'claude-settings.json'), 'broken');
    const broken = await gateCheck(home.path);
    assert.equal(broken.status, 'fail');
  });

  it('never runs commands in deployed settings and rejects non-executable targets', async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
    const dir = join(home.path, 'orchestrator', '.vespiary');
    await mkdir(dir, { recursive: true });
    const target = join(dir, 'stale cli');
    const marker = join(dir, 'executed');
    const path = join(dir, 'orchestrator-claude-settings.json');
    await writeFile(target, '', { mode: 0o600 });
    await writeFile(
      path,
      JSON.stringify({
        statusLine: { command: `${process.execPath} '${target}' status-line` },
      })
    );
    const broken = await gateCheck(home.path);
    assert.match(broken.detail, /EACCES.*stale cli/);
    await writeFile(
      path,
      JSON.stringify({ statusLine: { command: `/usr/bin/touch ${marker}` } })
    );
    const unsafe = await gateCheck(home.path);
    assert.equal(unsafe.status, 'fail');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  });

  it('accepts localhost without origins and HTTPS origins covered by the rpId', () => {
    assert.equal(webauthnCheck(settings(null, []), listen).status, 'ok');
    const covered = webauthnCheck(
      settings(
        'example.com',
        ['https://hive.example.com', 'https://example.com'],
        'https://hive.example.com'
      ),
      { ...listen, trustProxy: 'loopback' }
    );
    assert.equal(covered.status, 'ok');
  });

  it('warns of an HTTPS proxy that listen.trustProxy does not name', () => {
    for (const trustProxy of [undefined, false, []]) {
      const unnamed = webauthnCheck(
        settings(null, ['https://hive.example.com']),
        { ...listen, trustProxy }
      );
      assert.equal(unnamed.status, 'warn');
      assert.match(unnamed.detail, /listen\.trustProxy/);
    }
  });

  it('fails what browsers refuse', () => {
    const http = webauthnCheck(
      settings(null, ['http://hive.example.com']),
      listen
    );
    assert.equal(http.status, 'fail');
    assert.match(http.detail, /plain http/);
    const ip = webauthnCheck(
      settings('10.0.0.5', ['https://10.0.0.5']),
      listen
    );
    assert.equal(ip.status, 'fail');
    assert.match(ip.detail, /IP address/);
    const mismatch = webauthnCheck(
      settings('other.org', ['https://hive.example.com']),
      listen
    );
    assert.match(mismatch.detail, /does not cover/);
  });

  it('warns about setups that will not work from a browser', () => {
    const exposed = webauthnCheck(settings(null, []), {
      host: '0.0.0.0',
      port: 7700,
    });
    assert.equal(exposed.status, 'warn');
    const publicUrl = webauthnCheck(
      settings(
        null,
        ['https://hive.example.com'],
        'https://elsewhere.example.com'
      ),
      listen
    );
    assert.equal(publicUrl.status, 'warn');
  });
});

describe("the store's files in doctor", () => {
  it('is ok while the daemon holds its locks, and says what to do otherwise', () => {
    const held = storeFilesCheck({
      store: { driver: 'sqlite', files: { deleted: [], unlocked: [] } },
    });
    const unlocked = storeFilesCheck({
      store: {
        driver: 'sqlite',
        files: { deleted: [], unlocked: ['vespiary.db-shm'] },
      },
    });
    const deleted = storeFilesCheck({
      store: {
        driver: 'sqlite',
        files: { deleted: ['vespiary.db-wal'], unlocked: [] },
      },
    });

    assert.equal(held?.status, 'ok');
    assert.equal(unlocked?.status, 'warn');
    assert.match(String(unlocked?.detail), /Restart the daemon/);
    assert.equal(deleted?.status, 'fail');
    assert.match(String(deleted?.detail), /lost unless it stops cleanly/);
  });

  it('says what a PostgreSQL without pg_trgm lacks, and nothing else', () => {
    const slow = searchIndexCheck({
      store: { driver: 'postgres', files: null, searchIndex: false },
    });
    assert.equal(slow?.status, 'warn');
    assert.match(
      String(slow?.detail),
      /CREATE EXTENSION IF NOT EXISTS pg_trgm.*GRANT USAGE/
    );

    for (const store of [{ searchIndex: true }, {}, undefined]) {
      assert.equal(searchIndexCheck({ store }), null);
    }
  });

  it('has no check where the daemon cannot tell', () => {
    assert.equal(
      storeFilesCheck({ store: { driver: 'postgres', files: null } }),
      null
    );
    assert.equal(storeFilesCheck({ node: {} }), null, 'an older daemon');
  });

  it('never opens a SQLite store when the daemon does not answer', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'doctor-'));
    const url = join(dir.path, 'vespiary.db');
    const bytes = Buffer.from('not a database, so opening it would fail');

    await writeFile(url, bytes);

    const state = await daemonChecks(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      /** @type {any} */ ({ store: { driver: 'sqlite', url } })
    );
    const store = state.checks.find(check => check.id === 'store');
    const content = await readFile(url);
    const files = await readdir(dir.path);

    assert.equal(store?.status, 'skip');
    assert.match(String(store?.detail), /only through the daemon/);
    assert.deepEqual(content, bytes);
    assert.deepEqual(files, ['vespiary.db']);
  });

  it('says why a PostgreSQL store cannot be reached, as other commands do', async () => {
    // Two addresses, for which the driver gives an error without a message.
    const url = 'postgres://localhost:1/vespiary';
    const state = await daemonChecks(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      /** @type {any} */ ({ store: { driver: 'postgres', url } })
    );
    const store = state.checks.find(check => check.id === 'store');
    assert.equal(store?.status, 'fail');
    assert.match(String(store?.detail), /ECONNREFUSED/);
    assert.equal(state.checks.length, 2);

    const stderr = new PassThrough({ encoding: 'utf8' });
    const away = new StoreAway(new Error('connect ECONNREFUSED'));
    reportFailure(/** @type {any} */ ({ stdout: stderr, stderr }), away);
    assert.match(String(stderr.read()), /ECONNREFUSED/);
  });

  it('warns of a database that others on the way can read', async () => {
    const url = 'postgres://u:hush@db.invalid/vespiary';
    const { checks } = await daemonChecks(
      async () => {
        throw new Error('connect ECONNREFUSED');
      },
      /** @type {any} */ ({ store: { driver: 'postgres', url } })
    );
    const check = checks.find(({ id }) => id === 'store-connection');

    assert.equal(check?.status, 'warn');
    assert.match(String(check?.detail), /not encrypted/);
    assert.doesNotMatch(JSON.stringify(checks), /hush/);
  });
});

describe('vespiary doctor', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {string} */
  let bin;

  before(async () => {
    d = await startTestDaemon();
    temp = await tempDir();
    bin = await fakeBin(temp.dir, {
      bwrap: 'exit 1',
      claude: 'echo "2.1.346 (Claude Code)"',
      codex: 'echo "codex-cli 0.177.3"',
      opencode: 'echo "2.5.1"',
      grok: 'echo "grok 1.0.106"',
    });
  });

  after(async () => {
    await d.stop();
    await temp.cleanup();
  });

  it('checks tools, agents, the daemon and the store', async () => {
    const result = await cli(['doctor', '--json'], {
      env: {
        VESPIARY_HOME: d.home,
        HOME: temp.dir,
        PATH: `${bin}:${SYSTEM_PATH}`,
      },
    });
    const report = result.json();
    const byId = Object.fromEntries(
      report.checks.map((/** @type {any} */ check) => [check.id, check])
    );
    assert.equal(byId.home.detail, `${d.home} (VESPIARY_HOME)`);
    assert.equal(byId.node.status, 'ok');
    assert.equal(byId.git.status, 'ok');
    assert.equal(byId.daemon.status, 'ok', byId.daemon.detail);
    assert.equal(byId.store.status, 'ok');
    assert.equal(byId['agent:claude'].status, 'ok');
    assert.equal(byId['agent:claude'].data.version, '2.1.346');
    assert.equal(byId['agent:codex'].data.version, '0.177.3');
    assert.equal(byId.webauthn.status, 'ok');
    // What the daemon says reaches the check: without it, the detail differs.
    assert.equal(
      byId['home-entries']?.detail,
      'only looked at with an agent user'
    );
    assert.equal(result.code, report.ok ? 0 : 1);
  });

  it('warns about memories excluded from automatic context', async t => {
    t.mock.method(d.services.memories, 'execute', async () => ({
      items: [{ body: 'private content' }],
      reviewCount: 2,
    }));
    const result = await cli(['doctor', '--json'], {
      env: {
        VESPIARY_HOME: d.home,
        HOME: temp.dir,
        PATH: `${bin}:${SYSTEM_PATH}`,
      },
    });
    const check = result
      .json()
      .checks.find((/** @type {any} */ entry) => entry.id === 'memory-review');
    assert.equal(check?.status, 'warn');
    assert.match(check.detail, /2 excluded/);
    assert.doesNotMatch(check.detail, /private content/);
  });

  it('warns about tokens that no longer work', async () => {
    const { people, tokens } = d.services;
    const owner = await people.create({ name: 'Otis', roles: ['owner'] });
    await tokens.createFor({
      personId: owner.id,
      label: 'phone',
      permissions: [],
    });
    await tokens.create({
      label: 'laptop',
      role: 'operator',
      ownerId: owner.id,
    });
    await tokens.create({ label: 'gpu-box', role: 'node' });
    await tokens.create({ label: 'job', role: 'agent', scope: 'job:j_1' });
    const env = {
      VESPIARY_HOME: d.home,
      HOME: temp.dir,
      PATH: `${bin}:${SYSTEM_PATH}`,
    };
    const checks = [];

    for (const label of ['', 'graphs']) {
      if (label) {
        const { id } = await tokens.create({
          label,
          role: 'observer',
          ownerId: 'cli',
        });
        // As the upgrade to 0.3.0 marks them.
        await withStore(d, store =>
          store.run('UPDATE api_tokens SET retired = 1 WHERE id = ?', [id])
        );
      }

      const result = await cli(['doctor', '--json'], { env });
      checks.push(
        result
          .json()
          .checks.find((/** @type {any} */ entry) => entry.id === 'old-tokens')
      );
    }

    assert.equal(checks[0], undefined);
    assert.equal(checks[1]?.status, 'warn');
    assert.match(
      checks[1].detail,
      /^1 with a role and no person no longer work: graphs\. .* sign in instead/
    );
  });

  it('fails without the daemon and reports missing agents', async () => {
    const empty = await fakeBin(`${temp.dir}/none`, {});
    const result = await cli(['doctor', '--json'], {
      env: {
        VESPIARY_HOME: temp.dir,
        VESPIARY_SOCKET: `${temp.dir}/gone.sock`,
        HOME: temp.dir,
        PATH: empty,
      },
    });
    const report = result.json();
    const byId = Object.fromEntries(
      report.checks.map((/** @type {any} */ check) => [check.id, check])
    );
    assert.equal(byId.daemon.status, 'fail');
    assert.equal(byId['orchestrator-gate'].status, 'ok');
    assert.equal(byId.environment.status, 'warn');
    assert.match(byId.environment.detail, /no daemon answered/);
    assert.equal(byId['agent:claude'].data.source, 'local');
    assert.equal(byId.git.status, 'fail');
    assert.equal(byId['agent:claude'].status, 'skip');
    assert.match(byId['agent:claude'].detail, /vespiary install agents claude/);
    assert.equal(byId.webauthn.status, 'skip');
    assert.equal(report.ok, false);
    assert.equal(result.code, 1);
    const text = await cli(['doctor'], {
      env: {
        VESPIARY_HOME: temp.dir,
        VESPIARY_SOCKET: `${temp.dir}/gone.sock`,
        HOME: temp.dir,
        PATH: empty,
      },
    });
    assert.match(text.stdout, /git/);
  });

  it('warns about a Git that is too old for the jobs of a node and says what that breaks', async () => {
    const { toolChecks } = await import('../doctor/environment.mjs');
    const old = await fakeBin(`${temp.dir}/old-git`, {
      git: 'echo "git version 2.34.1"',
    });
    const [git] = await toolChecks({ PATH: old });
    assert.equal(git.status, 'warn');
    assert.match(
      git.detail,
      /^Git 2\.34\.1 is too old here, Vespiary needs 2\.43 or newer\. The merge queue cannot land work/
    );
    const statuses = [];
    for (const capabilities of [['agents'], null, ['files', 'runners']]) {
      const cluster = /** @type {any} */ ({ mode: 'satellite', capabilities });
      const [check] = await toolChecks({ PATH: old }, { cluster });
      statuses.push(check.status);
    }
    assert.deepEqual(statuses, ['warn', 'warn', 'ok']);
  });

  it('fails when an uninitialised home has no daemon, even with every tool installed', async () => {
    const git = await fakeBin(`${temp.dir}/git-only`, {
      git: 'echo "git version 2.50.0"',
    });
    const result = await cli(['doctor', '--json'], {
      env: {
        VESPIARY_HOME: `${temp.dir}/nonexistent`,
        HOME: temp.dir,
        PATH: git,
      },
    });
    const report = result.json();
    const byId = Object.fromEntries(
      report.checks.map((/** @type {any} */ check) => [check.id, check])
    );
    assert.equal(byId.git.status, 'ok');
    assert.equal(byId.daemon.status, 'fail');
    assert.equal(report.ok, false);
    assert.equal(result.code, 1);
  });

  it("checks with the daemon's PATH and agent user, not this shell's", async () => {
    // The field report: the Coder terminal's shortcut ran the CLI without the
    // unit's PATH (the agent CLIs are in ~/.local/bin) or VESPIARY_AGENT_USER.
    const unitBin = await fakeBin(`${temp.dir}/unit`, {
      claude: [
        'if [ "$1" = "--version" ]; then echo "2.1.352 (Claude Code)"; exit 0; fi',
        'exit 0',
      ].join('\n'),
      codex: [
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.177.3"; exit 0; fi',
        'exit 0',
      ].join('\n'),
    });
    await using unit = await startTestDaemon({
      env: {
        PATH: `${unitBin}:${SYSTEM_PATH}`,
        VESPIARY_AGENT_USER: 'vespiary-agent',
      },
      modules: [
        createProvidersModule({ env: { PATH: `${unitBin}:${SYSTEM_PATH}` } }),
      ],
    });
    // With an agent user, its group passes through the home.
    await chmod(unit.home, 0o710);
    const shell = await fakeBin(`${temp.dir}/shell`, {
      git: 'echo "git version 2.50.0"',
    });
    const result = await cli(['doctor', '--json'], {
      env: { VESPIARY_HOME: unit.home, HOME: temp.dir, PATH: shell },
    });
    const byId = Object.fromEntries(
      result.json().checks.map((/** @type {any} */ check) => [check.id, check])
    );
    assert.equal(byId['orchestrator-gate'].status, 'ok');
    assert.equal(byId.environment.status, 'ok');
    assert.match(byId.environment.detail, /the daemon's/);
    assert.match(byId.environment.detail, /agent user vespiary-agent/);
    assert.match(byId.environment.detail, new RegExp(`PATH ${unitBin}:`));
    assert.equal(byId.permissions.status, 'ok', byId.permissions.detail);
    assert.match(byId.permissions.detail, /home 710/);
    assert.equal(
      byId['agent:claude'].status,
      'ok',
      byId['agent:claude'].detail
    );
    assert.equal(byId['agent:claude'].data.version, '2.1.352');
    assert.equal(byId['agent:claude'].data.source, 'daemon');
    assert.equal(byId['agent:codex'].status, 'ok', byId['agent:codex'].detail);
  });

  it('fails when the configured swarm provider is not installed', async () => {
    const claudeOnly = await fakeBin(`${temp.dir}/claude-only`, {
      claude: 'echo "2.1.346 (Claude Code)"',
      git: 'echo "git version 2.50.0"',
    });
    const result = await cli(['doctor', '--json'], {
      env: { VESPIARY_HOME: d.home, HOME: temp.dir, PATH: claudeOnly },
    });
    const report = result.json();
    const byId = Object.fromEntries(
      report.checks.map((/** @type {any} */ check) => [check.id, check])
    );
    assert.equal(byId['agent:codex'].status, 'fail');
    assert.match(byId['agent:codex'].detail, /the swarm provider/);
    assert.equal(byId['agent:grok'].status, 'skip');
    assert.equal(byId['agent:claude'].status, 'ok');
    assert.match(byId['agent:claude'].detail, /the orchestrator provider/);
    assert.equal(report.ok, false);
    assert.equal(result.code, 1);
  });
});

describe('doctor runtime checks', () => {
  const healthy = {
    orchestrator: { enabled: true },
    swarm: { maxConcurrentJobs: 3 },
  };

  /**
   * The signing check for an email.
   *
   * @param {string | null} email - executor.gitUser.email
   * @returns {any} The check
   */
  const signing = email =>
    runtimeChecks(
      { orchestrator: { state: 'idle' } },
      {
        ...healthy,
        executor: {
          gitUser: { name: 'Vespiary', email },
          signing: { enabled: true },
        },
      },
      { channels: null, accounts: [], executor: null }
    ).find(check => check.id === 'signing');

  it('fails a failed orchestrator and warns about a paused swarm, broken channels and accounts', () => {
    const checks = runtimeChecks(
      { orchestrator: { state: 'failed', error: 'claude exited 1' } },
      { ...healthy, swarm: { maxConcurrentJobs: 0 } },
      {
        channels: [
          {
            id: 'telegram',
            enabled: true,
            status: 'error',
            detail: 'invalid bot token',
          },
        ],
        accounts: [
          {
            provider: 'claude',
            label: 'default',
            enabled: true,
            lastError: '401 invalid key',
          },
        ],
        executor: null,
      }
    );
    const byId = Object.fromEntries(checks.map(check => [check.id, check]));
    assert.equal(byId.orchestrator?.status, 'fail');
    assert.match(String(byId.orchestrator?.detail), /claude exited 1/);
    assert.equal(byId.swarm?.status, 'warn');
    assert.equal(byId.messaging?.status, 'warn');
    assert.match(
      String(byId.messaging?.detail),
      /telegram in error: invalid bot token/
    );
    assert.equal(byId.accounts?.status, 'warn');
    assert.match(
      String(byId.accounts?.detail),
      /claude\/default: 401 invalid key/
    );
  });

  it('is quiet on a healthy runtime and without the messaging module', () => {
    const checks = runtimeChecks({ orchestrator: { state: 'idle' } }, healthy, {
      channels: null,
      accounts: [],
      executor: {
        running: true,
        ready: true,
        notReady: null,
        launcher: 'isolated',
      },
    });
    assert.deepEqual(
      checks.map(check => [check.id, check.status]),
      [
        ['executor', 'ok'],
        ['orchestrator', 'ok'],
        ['swarm', 'ok'],
        ['accounts', 'skip'],
      ]
    );
  });

  /**
   * @param {string[]} problems - What the daemon's probe found
   * @returns {any} The job start check
   */
  const jobStart = problems =>
    runtimeChecks({ orchestrator: { state: 'idle' } }, healthy, {
      channels: null,
      accounts: [],
      executor: {
        running: true,
        ready: true,
        probe: { problems, commands: ['claude'], isolated: true },
      },
    }).find(check => check.id === 'job-start');

  it('shows what the daemon found when it tried a job', () => {
    const problem = 'the agent user cannot start a job: EROFS';
    assert.equal(jobStart([problem]).status, 'fail');
    assert.equal(jobStart([problem]).detail, problem);
    assert.equal(jobStart([]).status, 'ok');
    assert.match(jobStart([]).detail, /finds claude$/);
  });

  it('checks each enabled orchestrator on its own', () => {
    const none = { channels: null, accounts: [], executor: null };
    const checks = runtimeChecks(
      {
        orchestrator: { state: 'running' },
        orchestrators: [
          { id: 'main', enabled: true, state: 'running' },
          { id: 'second', enabled: true, state: 'failed', error: 'exit 1' },
          { id: 'spare', enabled: false, state: 'failed' },
        ],
      },
      healthy,
      none
    );
    const byId = Object.fromEntries(checks.map(check => [check.id, check]));
    assert.equal(byId.orchestrator?.status, 'ok', "main's own state");
    assert.equal(byId['orchestrator:second']?.status, 'fail');
    assert.match(
      String(byId['orchestrator:second']?.detail),
      /exit 1 \(vespiary orchestrators restart second\)/
    );
    assert.equal(byId['orchestrator:spare'], undefined, 'disabled is skipped');

    const mainFailed = runtimeChecks(
      {
        orchestrator: { state: 'failed' },
        orchestrators: [
          { id: 'main', enabled: true, state: 'failed' },
          { id: 'second', enabled: true, state: 'running' },
        ],
      },
      healthy,
      none
    ).find(check => check.id === 'orchestrator');
    assert.equal(mainFailed?.status, 'fail', 'a healthy other hides nothing');
  });

  it('warns about an orchestrator on a sign-in or first-run screen', () => {
    /** @type {[string, RegExp][]} */
    const cases = [
      ['needs_login', /vespiary accounts login/],
      ['needs_setup', /vespiary orchestrator attach/],
    ];
    for (const [state, hint] of cases) {
      const checks = runtimeChecks({ orchestrator: { state } }, healthy, {
        channels: null,
        accounts: [],
        executor: { running: true, ready: true, notReady: null },
      });
      const orchestrator = checks.find(check => check.id === 'orchestrator');
      assert.equal(orchestrator?.status, 'warn', state);
      assert.match(String(orchestrator?.detail), hint);
    }
  });

  /**
   * The capacity check for an executor's capacity.
   *
   * @param {any} jobCapacity - Its `jobCapacity`
   * @param {any} [swarm] - The swarm settings
   * @returns {Check | undefined}
   */
  const capacity = (jobCapacity, swarm = { maxConcurrentJobs: 3 }) =>
    runtimeChecks(
      { orchestrator: { state: 'idle' } },
      { ...healthy, swarm },
      {
        channels: null,
        accounts: [],
        executor: {
          running: true,
          ready: true,
          capacity: jobCapacity.limit,
          jobCapacity,
        },
      }
    ).find(check => check.id === 'swarm');

  it("shows the job limit this node's executor applies and where it comes from", () => {
    // The field report: a satellite joined with --capacity 2, whose own
    // settings keep the default of 3.
    const satellite = capacity({
      limit: 2,
      source: 'node',
      node: 2,
      settings: 3,
      runnerSlots: 0,
    });
    assert.equal(satellite?.status, 'ok');
    assert.equal(
      satellite?.detail,
      '2 (cluster.capacity); swarm.maxConcurrentJobs 3 does not apply here'
    );
    const runners = capacity({
      limit: 1,
      source: 'settings',
      node: null,
      settings: 3,
      runnerSlots: 2,
    });
    assert.equal(
      runners?.detail,
      '1 (swarm.maxConcurrentJobs 3, less 2 runner slots)'
    );
    const primary = capacity({
      limit: 0,
      source: 'node',
      node: 0,
      settings: 3,
      runnerSlots: 0,
    });
    assert.equal(primary?.status, 'ok', 'capacity 0 is deliberate');
    assert.match(primary?.detail ?? '', /^0 \(cluster\.capacity\);/);
    const paused = capacity(
      { limit: 0, source: 'settings', node: null, settings: 0, runnerSlots: 0 },
      { maxConcurrentJobs: 0 }
    );
    assert.equal(paused?.status, 'warn');
    assert.equal(
      paused?.detail,
      '0 (swarm.maxConcurrentJobs, paused); vespiary swarm max-jobs <n> resumes it'
    );
    const filesOnly = capacity({
      limit: 0,
      source: 'capabilities',
      node: null,
      settings: 3,
      runnerSlots: 0,
    });
    assert.equal(filesOnly?.status, 'ok');
    assert.equal(filesOnly?.detail, '0 (no agents capability)');

    // A daemon too old to say: the settings' limit, in the same words.
    const older = runtimeChecks(
      { orchestrator: { state: 'idle' } },
      { ...healthy, swarm: { maxConcurrentJobs: 3 } },
      { channels: null, accounts: [], executor: null }
    ).find(check => check.id === 'swarm');
    assert.equal(
      older?.detail,
      "3 (swarm.maxConcurrentJobs), unless this node's cluster.capacity says otherwise"
    );
  });

  it('skips the orchestrator on a satellite, which never runs one', () => {
    const checks = runtimeChecks(
      {
        node: { mode: 'satellite' },
        orchestrator: { state: 'unknown' },
        orchestrators: [{ id: 'second', enabled: true, state: 'failed' }],
      },
      healthy,
      { channels: null, accounts: [], executor: null }
    );
    const orchestrators = checks.filter(check =>
      check.id.startsWith('orchestrator')
    );
    assert.deepEqual(
      orchestrators.map(check => [check.id, check.status]),
      [['orchestrator', 'skip']]
    );
    assert.match(orchestrators[0]?.detail ?? '', /satellite never runs/);
  });

  /** @param {string[]} problems - What the probe found
   * @returns {any} The executor check */
  const executorOf = problems =>
    runtimeChecks({ orchestrator: { state: 'idle' } }, healthy, {
      channels: null,
      accounts: [],
      executor: {
        running: true,
        ready: true,
        probe: { problems, commands: [], isolated: true },
      },
    }).find(check => check.id === 'executor');

  it('warns of a ready executor whose job start did not go well', () => {
    assert.equal(executorOf([]).status, 'ok');
    assert.equal(executorOf(['Unsafe hook path']).status, 'warn');
    assert.equal(
      executorOf(['Unsafe hook path']).detail,
      'ready, but see job start'
    );
  });

  it('fails an executor that leases no jobs, with the reason', () => {
    const checks = runtimeChecks({ orchestrator: { state: 'idle' } }, healthy, {
      channels: null,
      accounts: [],
      executor: {
        running: true,
        ready: false,
        notReady: 'executor.agentUser vespiary-agent does not exist',
      },
    });
    const executor = checks.find(check => check.id === 'executor');
    assert.equal(executor?.status, 'fail');
    assert.match(
      String(executor?.detail),
      /no jobs are leased: executor.agentUser vespiary-agent does not exist/
    );
  });

  it('warns when commits are signed as the default vespiary@localhost', () => {
    const unset = signing(null);
    assert.equal(unset?.status, 'warn');
    assert.match(String(unset?.detail), /vespiary@localhost/);
    assert.match(String(unset?.detail), /executor\.gitUser\.email/);
    assert.equal(signing('vespiary@localhost')?.status, 'warn');
    assert.equal(signing('bot@example.com')?.status, 'ok');
  });

  it('only fails missing agents the settings use', () => {
    const roles = providerRoles({
      orchestrator: { enabled: false, provider: 'claude' },
      swarm: { provider: 'codex', review: { enabled: true, provider: 'grok' } },
    });
    assert.deepEqual(
      [...roles],
      [
        ['codex', ['swarm']],
        ['grok', ['reviewer']],
      ]
    );
    assert.equal(
      agentCheck('claude', { installed: false }, roles.get('claude')).status,
      'skip'
    );
    assert.equal(
      agentCheck('codex', { installed: false }, roles.get('codex')).status,
      'fail'
    );
  });

  it('names the account a login comes from, and does not warn on a node that runs no jobs', () => {
    const login = /** @type {const} */ ({
      authenticated: true,
      via: 'account',
      account: { id: 'acc_1', label: 'work' },
      checked: 1,
    });
    const viaAccount = agentCheck(
      'codex',
      { installed: true, version: '0.177.3', authenticated: true },
      ['swarm'],
      { login }
    );
    assert.equal(viaAccount.status, 'ok');
    assert.equal(
      viaAccount.detail,
      '0.177.3, authenticated through account work, the swarm provider'
    );

    const loggedOut = {
      installed: true,
      version: '0.177.3',
      authenticated: false,
    };
    assert.equal(agentCheck('codex', loggedOut, ['swarm']).status, 'warn');
    const idle = agentCheck('codex', loggedOut, ['swarm'], { needed: false });
    assert.equal(idle.status, 'ok');
    assert.match(idle.detail, /not needed on this node/);
  });

  it('counts a login account of the daemon when the default home is logged out', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-doctor-'));
    const codex = join(temp.path, 'codex');
    await writeFile(
      codex,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.177.3"; exit 0; fi',
        'if [ "$1 $2" = "login status" ]; then test -f "$CODEX_HOME/auth.json"; exit $?; fi',
        'exit 2',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const home = join(temp.path, 'accounts', 'acc_1');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), '{}');
    const all = {
      providers: {
        claude: { enabled: false },
        codex: { command: codex },
        opencode: { enabled: false },
        grok: { enabled: false },
        perplexity: { enabled: false },
      },
      swarm: { provider: 'codex' },
    };
    const accounts = [
      {
        id: 'acc_1',
        provider: 'codex',
        label: 'me',
        authKind: 'cli_login',
        secret: { set: false },
        enabled: true,
      },
    ];
    const env = { PATH: process.env.PATH };
    const plain = await agentChecks(all, env);
    const without = plain.find(check => check.id === 'agent:codex');
    assert.equal(without?.status, 'warn');
    const counted = await agentChecks(all, env, { home: temp.path, accounts });
    const withAccount = counted.find(check => check.id === 'agent:codex');
    assert.equal(withAccount?.status, 'ok');
    assert.match(withAccount?.detail ?? '', /authenticated through account me/);

    // Same rule as GET /providers: a satellite that runs no jobs needs no
    // login, even for the provider its settings name as orchestrator.
    const satellite = await agentChecks(
      { ...all, orchestrator: { enabled: true, provider: 'codex' } },
      env,
      { mode: 'satellite', capacity: 0 }
    );
    const idle = satellite.find(check => check.id === 'agent:codex');
    assert.equal(idle?.status, 'ok');
    assert.match(idle?.detail ?? '', /not logged in, not needed on this node/);

    // A Mac runs local models only: the swarm's Codex is not its business.
    const mac = await agentChecks(
      { ...all, providers: { ...all.providers, codex: { command: '/none' } } },
      env,
      { mode: 'satellite', capacity: 2, platform: 'darwin' }
    );
    const skipped = mac.find(check => check.id === 'agent:codex');
    assert.equal(skipped?.status, 'skip');
  });

  it('holds a node only to the roles it fills: no orchestrator on a satellite, no jobs at capacity 0', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'vsp-doctor-'));
    const claude = join(temp.path, 'claude');
    await writeFile(
      claude,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2.1.352 (Claude Code)"; exit 0; fi',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const missing = join(temp.path, 'missing');
    const off = { enabled: false };
    /**
     * @param {Record<string, any>} providers
     * @returns
     * {{ providers: { opencode: { enabled: boolean;
     *   };
     *   grok: { enabled: boolean;
     *   };
     *   perplexity: { enabled: boolean;
     *   };
     *   ollama: { enabled: boolean;
     *   };
     *   mlx: { enabled: boolean;
     *   };
     *   };
     *   orchestrator: { enabled: boolean;
     *   provider: string;
     *   };
     *   swarm: { provider: string;
     *   review: { enabled: boolean;
     *   };
     *   };
     *   }}
     */
    const withProviders = providers => ({
      providers: {
        opencode: off,
        grok: off,
        perplexity: off,
        ollama: off,
        mlx: off,
        ...providers,
      },
      orchestrator: { enabled: true, provider: 'claude' },
      swarm: { provider: 'codex', review: { enabled: false } },
    });
    const env = { PATH: process.env.PATH };
    /**
     * @param {Record<string, any>} providers
     * @param {{ mode: string, capacity: number }} node
     * @returns {Promise<{ [k: string]: Check; }>}
     */
    const byId = async (providers, node) => {
      const checks = await agentChecks(withProviders(providers), env, {
        ...node,
        platform: 'linux',
      });
      return Object.fromEntries(checks.map(check => [check.id, check]));
    };

    // The field report: a satellite that runs jobs, with the orchestrator's
    // Claude Code installed and logged out.
    const satellite = await byId(
      { claude: { command: claude }, codex: { command: missing } },
      { mode: 'satellite', capacity: 2 }
    );
    const loggedOut = satellite['agent:claude'];
    assert.doesNotMatch(loggedOut?.detail ?? '', /orchestrator/);
    assert.equal(loggedOut?.status, 'ok', 'it runs no claude role here');
    assert.match(
      loggedOut?.detail ?? '',
      /not logged in, not needed on this node/
    );
    assert.equal(satellite['agent:codex']?.status, 'fail', 'it runs jobs');

    const noClaude = await byId(
      { claude: { command: missing }, codex: { command: missing } },
      { mode: 'satellite', capacity: 2 }
    );
    assert.equal(noClaude['agent:claude']?.status, 'skip');
    const disabled = await byId(
      { claude: off, codex: { command: missing } },
      { mode: 'satellite', capacity: 2 }
    );
    assert.equal(disabled['agent:claude']?.status, 'skip');

    // A primary whose jobs all run on satellites needs no swarm CLI.
    const primary = await byId(
      { claude: { command: claude }, codex: { command: missing } },
      { mode: 'standalone', capacity: 0 }
    );
    assert.equal(primary['agent:codex']?.status, 'skip');
    assert.match(primary['agent:claude']?.detail ?? '', /orchestrator/);
    assert.equal(primary['agent:claude']?.status, 'warn');
  });

  it("judges the daemon's detection by the roles on its node, not its login rule", () => {
    // GET /providers says a satellite that runs jobs needs every provider a
    // job may ask for; doctor holds it only to the roles it fills there.
    const body = {
      node: { mode: 'satellite', capacity: 2 },
      providers: ['claude', 'codex'].map(id => ({
        id,
        enabled: true,
        detected: { installed: true, version: '1.0.0', authenticated: false },
        login: { authenticated: false, needed: true },
      })),
    };
    const roles = {
      orchestrator: { enabled: true, provider: 'claude' },
      swarm: { provider: 'codex', review: { enabled: false } },
    };
    const checks = Object.fromEntries(
      reportedAgentChecks(body, roles, 'linux').map(check => [check.id, check])
    );
    assert.equal(checks['agent:claude']?.status, 'ok');
    assert.match(
      checks['agent:claude']?.detail ?? '',
      /not logged in, not needed on this node/
    );
    assert.equal(checks['agent:codex']?.status, 'warn');
    assert.match(checks['agent:codex']?.detail ?? '', /the swarm provider/);

    // Without the settings, the daemon's own rule stands.
    const unknown = reportedAgentChecks(body, null, 'linux');
    assert.ok(unknown.every(check => check.status === 'warn'));
  });

  it('warns of a local model server that is not used, and fails when a role needs it', () => {
    const refused = 'anna (uid 1001) runs the server at http://127.0.0.1:11434';
    for (const [roles, status] of /** @type {const} */ ([
      [[], 'warn'],
      [['swarm'], 'fail'],
    ])) {
      const check = agentCheck(
        'ollama',
        {
          installed: false,
          local: {
            runtime: 'ollama',
            url: 'http://127.0.0.1:11434',
            supported: true,
            installed: false,
            running: false,
            refused,
            models: [],
            modelPulled: null,
          },
        },
        [...roles]
      );
      assert.equal(check.status, status);
      assert.equal(check.detail, refused);
    }
  });

  it('reports an agent CLI that is not executable instead of telling to install it', () => {
    const check = agentCheck(
      'codex',
      {
        installed: false,
        errorCode: 'EACCES',
        detail: '/usr/bin/codex is not executable (EACCES)',
      },
      ['swarm']
    );
    assert.equal(check.status, 'fail');
    assert.equal(
      check.detail,
      'not executable, the swarm provider (/usr/bin/codex is not executable (EACCES))'
    );
  });
});

/**
 * What the daemon answered.
 *
 * @param {Record<string, unknown>} fields - What differs
 * @returns {any} The state
 */
const daemon = fields => ({
  checks: [],
  status: null,
  settings: null,
  runtime: { channels: null, accounts: [], executor: null },
  environment: null,
  local: true,
  up: true,
  ...fields,
});

describe('doctor environment', () => {
  const env = { PATH: '/shell/bin' };
  const config = /** @type {any} */ ({
    home: '/shell/home',
    configFile: '/shell/home/config.yaml',
    masterKey: { file: '/shell/home/master.key' },
    executor: { agentUser: null, agentSocket: '/run/a.sock' },
    cluster: { mode: 'standalone', capacity: null, labels: [] },
  });
  const environment = {
    nodeId: 'n_1',
    user: 'vespiary',
    platform: 'linux',
    path: '/daemon/bin',
    home: '/srv/vespiary',
    configFile: '/srv/vespiary/config.yaml',
    masterKeyFile: null,
    executor: { agentUser: 'vespiary-agent', agentSocket: '/run/b.sock' },
    cluster: { mode: 'satellite', capacity: 2, labels: ['gpu'] },
  };

  it("uses the daemon's over its unix socket", () => {
    const used = resolveEnvironment({
      env,
      config,
      daemon: daemon({ environment }),
    });
    assert.equal(used.source, 'daemon');
    assert.equal(used.env.PATH, '/daemon/bin');
    assert.equal(used.config?.home, '/srv/vespiary');
    assert.equal(used.config?.executor.agentUser, 'vespiary-agent');
    assert.deepEqual(used.config?.masterKey, { env: 'VESPIARY_MASTER_KEY' });
    assert.equal(used.config?.cluster.mode, 'satellite');
    assert.equal(used.check.status, 'ok');
  });

  it("falls back to this shell's, and says why", () => {
    /** @type {[Record<string, unknown>, string, RegExp][]} */
    const cases = [
      [{ up: false, local: false }, 'warn', /no daemon answered/],
      [{ environment, local: false }, 'ok', /runs elsewhere/],
      [{ environment: null }, 'warn', /does not say what it runs with/],
    ];
    for (const [state, status, reason] of cases) {
      const used = resolveEnvironment({ env, config, daemon: daemon(state) });
      assert.equal(used.source, 'local');
      assert.equal(used.env, env);
      assert.equal(used.config, config);
      assert.equal(used.check.status, status);
      assert.match(used.check.detail, reason);
    }
  });
});

describe('parseSse', () => {
  it('parses frames split across chunks, with ids and multi-line data', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'id: 1\nevent: job.state\nda',
      'ta: {"a":1}\n\n: keep-alive\n\nid: 2\ndata: line one\ndata: line two\n\n',
      'event:\rdata: CR-only\r\rdata: split\r',
      '\ndata: CRLF\r\n\r\n',
    ];
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    /** @type {any[]} */
    const events = [];
    for await (const event of parseSse(body)) {
      events.push(event);
    }
    assert.deepEqual(events, [
      { id: '1', event: 'job.state', data: '{"a":1}' },
      { id: '2', event: 'message', data: 'line one\nline two' },
      { id: '2', event: 'message', data: 'CR-only' },
      { id: '2', event: 'message', data: 'split\nCRLF' },
    ]);
  });
});

describe('doctor git checks', () => {
  it("shows the daemon's git checks, and skips them without a daemon or on a satellite", async () => {
    const { gitChecks } = await import('../doctor/git.mjs');
    const checks = [
      {
        id: 'git-identity',
        label: 'git identity',
        status: 'warn',
        detail: 'x',
      },
    ];
    const client = /** @type {any} */ ({ get: async () => ({ checks }) });
    const shown = await gitChecks(async () => client, {
      up: true,
      satellite: false,
    });
    assert.deepEqual(shown, checks);
    const down = await gitChecks(async () => client, {
      up: false,
      satellite: false,
    });
    assert.equal(down[0]?.status, 'skip');
    const satellite = await gitChecks(async () => client, {
      up: true,
      satellite: true,
    });
    assert.match(satellite[0]?.detail ?? '', /primary/);
    const failing = /** @type {any} */ ({
      get: async () => {
        throw new Error('route not found');
      },
    });
    const old = await gitChecks(async () => failing, {
      up: true,
      satellite: false,
    });
    assert.equal(old[0]?.status, 'skip');
  });
});
