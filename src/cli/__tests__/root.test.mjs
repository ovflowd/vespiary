import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { runAs } from '#test/account.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { gpuTarget } from '../gpu/target.mjs';
import { buildProgram } from '../index.mjs';
import { serviceConfig } from '../install-reviews.mjs';
import { renderUnit, unitPath } from '../systemd.mjs';
import { installTerms } from '../terms.mjs';
import { cli, fakeBin, tempDir } from './fixtures/cli.mjs';

/** @import { TestContext } from 'node:test' */

const me = userInfo();
const linux = process.platform === 'linux' && me.uid !== 0;

/**
 * Makes the CLI take this process for root's: the test's own files are then
 * those of another user, as the daemon's are for root.
 *
 * @param {TestContext} t - The test
 * @returns {void}
 */
const asRoot = t => {
  t.mock.method(/** @type {any} */ (process), 'getuid', () => 0);
};

describe('commands run as root', { skip: !linux }, () => {
  useFixtureUmask();
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {string} */
  let home;
  /** @type {Record<string, string>} */
  let env;
  let count = 0;

  before(async () => {
    temp = await tempDir('vsp-root-');
  });
  after(async () => {
    await temp.cleanup();
  });
  beforeEach(async () => {
    count += 1;
    home = join(temp.dir, `h${count}`);
    await mkdir(join(home, 'run'), { recursive: true });
    env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent' };
  });

  /** @returns {any} What the installer gets for the data directory */
  const context = (target = home, config = '') => ({
    opts: { home: target, config, systemdSystem: true },
    io: { env, cwd: '/' },
  });

  it('refuse a config file or socket of another user, and take what is root’s', async t => {
    asRoot(t);
    const config = join(home, 'config.yaml');
    await writeFile(config, '');
    const refused = await cli(
      ['doctor', '--home', '/usr', '--config', config],
      { env }
    );
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /config\.yaml belongs to/);
    const socket = await cli(['status', '--socket', join(home, 's.sock')], {
      env,
    });
    assert.match(socket.stderr, new RegExp(`${home} belongs to`));
    await symlink('/usr', join(home, 'link'));
    const linked = await cli(['status', '--home', join(home, 'link/none')], {
      env,
    });
    assert.match(linked.stderr, /link belongs to/, 'it can lead elsewhere');
    const own = await cli(['status', '--socket', '/run/none.sock'], { env });
    assert.match(own.stderr, /cannot reach the Vespiary daemon/);
    const remote = await cli(['status', '--url', 'http://127.0.0.1:1'], {
      env: { ...env, VESPIARY_HOME: home },
    });
    assert.match(remote.stderr, /cannot reach the Vespiary daemon/);
  });

  it('print a command that reaches the same daemon from anywhere', async t => {
    asRoot(t);
    const socket = join(home, 'run', 'other.sock');
    const config = join(home, 'config.yaml');
    const sudo = runAs(me);
    /** @type {[string[], Record<string, string>, string][]} */
    const cases = [
      [
        ['status'],
        { VESPIARY_SOCKET: socket },
        `env VESPIARY_SOCKET=${socket}`,
      ],
      [
        ['status'],
        { VESPIARY_CONFIG: config },
        `env VESPIARY_CONFIG=${config}`,
      ],
    ];
    await writeFile(config, '');

    for (const [args, vars, target] of cases) {
      const refused = await cli(args, { env: { ...env, ...vars } });
      const line = `${sudo} ${target} vespiary ${args.join(' ')}\n`;
      assert.ok(refused.stderr.endsWith(line), refused.stderr);
    }

    for (const args of [['--home', '.'], ['--home=.']]) {
      const refused = await cli(['status', ...args], { env, cwd: home });
      assert.match(refused.stderr, new RegExp(`--home[ =]${home}\n$`));
    }
  });

  it('print no secret they were given', async t => {
    asRoot(t);
    const secrets = ['--token', 'made-up-1', '--secret=made-up-2'];
    const kept = ['--app-key', '@key.pem', '--github-token', 'env:NAME'];
    const args = ['runners', 'add', 'github', '--home', home];
    const node = ['--node', 'n_abc', '--scope', 'org:acme', '--count', '1'];
    const refused = await cli([...args, ...node, ...secrets, ...kept], { env });
    assert.match(refused.stderr, /belongs to/);
    assert.match(refused.stderr, /--token - --secret=- --app-key @key\.pem/);
    assert.match(refused.stderr, /--github-token env:NAME/);
    assert.doesNotMatch(refused.stderr, /made-up/);
  });

  it('look up who owns a path without the PATH root was given', async t => {
    asRoot(t);
    const bin = await fakeBin(home, { getent: `echo ran > ${home}/marker` });
    const refused = await cli(['status', '--home', home], {
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    assert.match(refused.stderr, new RegExp(`belongs to ${me.username}`));
    await assert.rejects(stat(join(home, 'marker')), { code: 'ENOENT' });
  });

  it('updates finds the daemon without evaluating the config', async t => {
    asRoot(t);
    await writeFile(
      join(home, 'config.yaml'),
      `store:\n  driver: postgres\n  url: file:${join(home, 'none')}\n`
    );
    const program = buildProgram(/** @type {any} */ ({ env, cwd: '/' }));
    const updates = program.commands.find(child => child.name() === 'updates');
    const socket = join(home, 'run', 'vespiary.sock');

    for (const command of updates?.commands ?? []) {
      const args = command.registeredArguments.map(() => 'claude');
      const yes = command.options.some(option => option.long === '--yes');
      const line = ['updates', command.name(), ...args, '--home', home];
      const result = await cli(yes ? [...line, '--yes'] : line, { env });
      assert.match(
        result.stderr,
        new RegExp(`cannot reach the Vespiary daemon at unix socket ${socket}`),
        line.join(' ')
      );
    }

    assert.ok((updates?.commands.length ?? 0) > 4);
  });

  it('refuse a data directory that root cannot look at', async t => {
    asRoot(t);
    const closed = join(home, 'closed');
    await mkdir(closed, { mode: 0o000 });
    const refused = await cli(['doctor', '--home', join(closed, 'data')], {
      env,
    });
    await chmod(closed, 0o700);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /cannot see who owns .*data \(EACCES\)/);
  });

  it('doctor runs nothing from the PATH the daemon names', async t => {
    const bin = await fakeBin(home, {
      git: `echo ran >> ${home}/marker; echo git version 9`,
      tmux: `echo ran >> ${home}/marker; echo tmux 9`,
    });
    const answers = /** @type {Record<string, unknown>} */ ({
      '/api/v1/status': { node: { version: 'x' }, orchestrator: {} },
      '/api/v1/settings': { sections: {} },
      '/api/v1/accounts': { accounts: [] },
      '/api/v1/environment': {
        user: me.username,
        path: `${bin}:/usr/bin:/bin`,
        home,
        configFile: join(home, 'config.yaml'),
        executor: { agentUser: null },
        cluster: { labels: [], mode: 'standalone' },
      },
    });
    const server = createServer((request, response) => {
      const answer = answers[(request.url ?? '').split('?')[0] ?? ''];
      const health = /^\/(healthz|readyz)$/.test(request.url ?? '');
      response.writeHead(answer || health ? 200 : 404, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(answer ?? {}));
    });
    await new Promise(resolve => {
      server.listen(join(home, 'run', 'vespiary.sock'), () => resolve(null));
    });
    t.after(() => server.close());

    asRoot(t);
    const result = await cli(['doctor', '--home', home], { env });
    await assert.rejects(stat(join(home, 'marker')), { code: 'ENOENT' });
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      new RegExp(`${runAs(me)} vespiary doctor --home ${home}`)
    );
  });

  describe('install service', () => {
    it('leaves the store and every reference of the config alone', async t => {
      asRoot(t);
      const config = join(home, 'config.yaml');
      await writeFile(
        config,
        `store:\n  driver: postgres\n  url: file:${join(home, 'none')}\ncluster:\n  nodeToken: env:NOT_SET\nlisten:\n  port: 8800\n`
      );
      const plain = await serviceConfig(context(), true);
      assert.equal(plain.listen.port, 8800);
      assert.equal(plain.home, home);
      assert.ok(!('store' in plain) && !('cluster' in plain));
    });

    it('does not open the database, whose files keep their mode', async t => {
      const daemon = await startTestDaemon({ modules: [] });
      const target = daemon.home;
      const { kv } = daemon.services;
      t.after(() => daemon.stop());
      await kv.set('integration.terms', 'codex:install', { version: 'old' });
      const shm = join(target, 'vespiary.db-shm');
      await chmod(shm, 0o640);

      asRoot(t);
      await serviceConfig(context(target), true);
      const info = await stat(shm);
      assert.equal(info.mode & 0o777, 0o640);
      const deferred = await kv.get('integration.review', 'codex:install');
      assert.ok(!deferred, 'the daemon defers it at its next start');
    });

    it('takes no config through a link, from a third user or of any size', async t => {
      asRoot(t);
      const config = join(home, 'config.yaml');
      const real = join(home, 'real.yaml');
      await writeFile(real, 'listen:\n  port: 8800\n');
      await symlink(real, config);
      await assert.rejects(
        serviceConfig(context(), true),
        /is a link or not a regular file/
      );
      await assert.rejects(
        serviceConfig(context('/usr', real), true),
        /neither root nor the owner of the data directory/
      );
      await writeFile(real, `#${'x'.repeat(1024 * 1024)}`);
      await assert.rejects(
        serviceConfig(context(home, real), true),
        /is larger than/
      );
      const keys = Array.from({ length: 20_000 }, (_, key) => `k${key}: 1`);
      await writeFile(real, keys.join('\n'));
      const started = Date.now();
      await assert.rejects(
        serviceConfig(context(home, real), true),
        /unknown fields/
      );
      assert.ok(Date.now() - started < 10_000, 'a long file takes no minutes');
      await writeFile(real, 'secret-line: [\n');
      await assert.rejects(serviceConfig(context(home, real), true), error => {
        assert.match(String(error), /is not valid YAML/);
        assert.doesNotMatch(String(error), /secret-line/);
        return true;
      });
      await writeFile(real, 'listen:\n  port: x\nsecret-line: 1\n');
      await assert.rejects(serviceConfig(context(home, real), true), error => {
        assert.match(String(error), /listen\.port/);
        assert.doesNotMatch(String(error), /secret-line/);
        return true;
      });
    });

    it('does not let a config of another user choose the data directory', async t => {
      asRoot(t);
      const file = join(home, 'elsewhere.yaml');
      await writeFile(
        file,
        `home: ${JSON.stringify(`${home}"\nExecStartPre=+/bin/true\nX="`)}\n`
      );
      const args = ['install', 'service', '--systemd-system', '--print'];
      const user = ['--user', me.username, '--config', file];
      const refused = await cli([...args, ...user], { env });
      assert.equal(refused.code, 1, refused.stdout);
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /pass the one to use with --home/);
      const named = await cli([...args, ...user, '--home', home], { env });
      assert.equal(named.code, 0, named.stderr);
      assert.doesNotMatch(named.stdout, /ExecStartPre/);
    });

    it('opens a port below 1024 only when root names it', async t => {
      asRoot(t);
      await writeFile(join(home, 'config.yaml'), 'listen:\n  port: 443\n');
      await assert.rejects(
        serviceConfig(context(), true),
        /only root may open.*VESPIARY_LISTEN_PORT=443/
      );
      env.VESPIARY_LISTEN_PORT = '443';
      const config = await serviceConfig(context(), true);
      assert.equal(config.listen.port, 443);
    });

    it('runs the daemon as the owner of its data directory, never as root by default', async t => {
      asRoot(t);
      const args = ['install', 'service', '--systemd-system', '--print'];
      const owner = await cli([...args, '--home', home], { env });
      assert.equal(owner.code, 0, owner.stderr);
      assert.match(owner.stdout, new RegExp(`^User=${me.username}$`, 'm'));
      const none = await cli([...args, '--home', '/usr'], { env });
      assert.equal(none.code, 1);
      assert.match(none.stderr, /\/usr belongs to no user but root/);
      const zero = await cli([...args, '--home', home, '--user', '0'], { env });
      assert.match(zero.stderr, /0 is root.*pass --user root/);
      const user = await cli(
        ['install', 'service', '--systemd-user', '--print', '--home', home],
        { env }
      );
      assert.match(user.stderr, /user service of root's/);
      const named = await cli([...args, '--home', home, '--user', 'root'], {
        env,
      });
      assert.match(named.stdout, /^User=root$/m);
    });

    it(
      'takes the default data directory of the HOME that sudo kept, and its owner',
      { skip: existsSync(unitPath('system', {})) && 'a service is installed' },
      async t => {
        asRoot(t);
        const data = join(home, '.local', 'share', 'vespiary');
        await mkdir(data, { recursive: true });
        await writeFile(join(data, 'config.yaml'), 'listen:\n  port: 8800\n');
        const { stdout, stderr } = await cli(
          ['install', 'service', '--systemd-system', '--print'],
          { env: { ...env, HOME: home } }
        );
        assert.match(stdout, new RegExp(`^User=${me.username}$`, 'm'), stderr);
        assert.ok(stdout.includes(`"VESPIARY_HOME=${data}"`), stdout);
      }
    );

    it('puts no line break into a unit', () => {
      const options = {
        scope: /** @type {const} */ ('system'),
        home: '/var/lib/vespiary',
        user: 'vespiary',
        userHome: '/var/lib/vespiary',
      };
      const bad = '/x"\nExecStartPre=+/bin/true';
      assert.throws(
        () => renderUnit({ ...options, home: bad }),
        /control character/
      );
      assert.throws(
        () => renderUnit({ ...options, nodePath: bad }),
        /control character/
      );
    });
  });

  it('install agents puts and runs nothing in another user’s home', async t => {
    asRoot(t);
    const bin = await fakeBin(home, { npm: `echo ran > ${home}/marker` });
    const args = ['install', 'agents', 'codex', '--accept-terms'];
    const result = await cli(args, {
      env: { ...env, HOME: home, PATH: `${bin}:${env.PATH}` },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /belongs to .* vespiary install agents codex/);
    const prefix = await cli([...args, '--prefix', join(home, 'new')], {
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    });
    assert.match(prefix.stderr, new RegExp(`${home} belongs to`));
    await assert.rejects(stat(join(home, 'marker')), { code: 'ENOENT' });
  });

  it('take accepted terms from the running daemon, not from its store', async t => {
    const daemon = await startTestDaemon({ modules: [] });
    let running = true;
    const stop = async () => {
      if (running) {
        running = false;
        await daemon.daemon.stop();
      }
    };
    t.after(stop);
    const { kv } = daemon.services;
    const version = TERMS['github-actions']?.version;
    const receipts = 'integration.terms';
    /** @type {string[]} */
    const warnings = [];
    const ctx = /** @type {any} */ ({
      opts: { home: daemon.home },
      io: { env, cwd: '/' },
      interactive: false,
      out: {
        info() {},
        warn: (/** @type {string} */ text) => warnings.push(text),
      },
    });
    const shm = join(daemon.home, 'vespiary.db-shm');
    await chmod(shm, 0o640);
    asRoot(t);

    await assert.rejects(
      installTerms(ctx, 'github-actions'),
      /Acknowledge with --accept-terms/
    );
    await kv.set(receipts, 'github-actions:install', { version });
    await installTerms(ctx, 'github-actions');
    assert.deepEqual(warnings, []);
    await kv.set(receipts, 'github-actions:install', { version: 'old' });
    await installTerms(ctx, 'github-actions');
    assert.match(warnings[0] ?? '', /terms changed/);
    const info = await stat(shm);
    assert.equal(info.mode & 0o777, 0o640);

    await stop();
    ctx.opts.acceptTerms = true;
    await assert.rejects(
      installTerms(ctx, 'github-actions'),
      /Start the target daemon/
    );

    warnings.length = 0;
    const bin = await fakeBin(home, { codex: 'exit 0' });
    ctx.io.env = { ...env, PATH: bin };
    await installTerms(ctx, 'codex');
    assert.match(warnings.join('\n'), /^the daemon is stopped, so/);
  });

  it('init touches no other user’s home and installs no daemon', async t => {
    asRoot(t);
    const config = join(home, 'config.yaml');
    const args = ['init', '--non-interactive', '--home', home];
    const foreign = await cli(args, { env });
    assert.equal(foreign.code, 1);
    assert.match(foreign.stderr, new RegExp(`${runAs(me)} vespiary init`));
    await assert.rejects(stat(config), { code: 'ENOENT' });
    const service = await cli([...args, '--service', 'systemd'], { env });
    assert.match(service.stderr, /installs no service|sudo -i?u/);
    const own = await cli(
      [
        'init',
        '--non-interactive',
        '--home',
        '/usr/none',
        '--service',
        'systemd',
      ],
      { env }
    );
    assert.equal(own.code, 1);
    assert.match(own.stderr, /as root, init installs no service/);
  });

  it('signer setup leaves the folder of the signer’s user to that user', async t => {
    asRoot(t);
    const keys = join(home, 'keys');
    await mkdir(keys);
    const result = await cli(['signer', 'setup', '--key-dir', keys], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /belongs to .* vespiary signer setup/);
    await assert.rejects(stat(join(keys, 'key')), { code: 'ENOENT' });
  });

  it(
    'install gpu does not wait on a pipe in another user’s home',
    { timeout: 20_000 },
    async () => {
      const file = join(home, '.config', 'docker', 'daemon.json');
      await mkdir(dirname(file), { recursive: true });
      execFileSync('mkfifo', [file]);
      const bin = await fakeBin(home, {
        getent: `echo "other:x:990:990::${home}:/bin/sh"`,
        id: 'echo other',
      });
      const target = await gpuTarget(
        /** @type {any} */ ({ docker: { rootless: null } }),
        {
          user: 'other',
          docker: 'rootless',
          labels: [],
          env: { PATH: `${bin}:/usr/bin:/bin` },
        }
      );
      assert.equal(target.runtimeConfigured, false);
    }
  );

  it('install gpu asks whose Docker when only the daemon’s config says', async t => {
    asRoot(t);
    const config = join(home, 'config.yaml');
    await writeFile(config, 'executor:\n  agentUser: nobody\n');
    const args = ['install', 'gpu', '--print', '--home', home];
    const refused = await cli(args, { env });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /names the agent user nobody: pass --user/);
    const text = await readFile(config, 'utf8');
    assert.match(text, /nobody/);
    const named = await cli([...args, '--user', 'nobody'], { env });
    assert.equal(named.code, 0, named.stderr);
  });
});
