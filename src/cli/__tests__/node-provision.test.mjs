import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { join } from 'node:path';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { computeBuild, ownBuild } from '#core/build.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { runCommand } from '#core/process.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { withStore } from '#test/sessions.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { which } from '../system.mjs';
import { cli } from './fixtures/cli.mjs';
import {
  assertUntouched,
  newMachine,
  NODE_ID,
  probeFinds,
  replace,
  ROOT,
  session,
} from './fixtures/machine.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { FakeMachine } from './fixtures/machine.mjs' */
/** @import { CliResult } from './fixtures/cli.mjs' */

const HOST = 'me@gpu-box.example';

/** An address where nothing answers. */
const NOWHERE = 'http://127.0.0.1:59998';

const KEYGEN = ['-q', '-t', 'ed25519', '-N', '', '-f'];

/**
 * The config of a node.
 *
 * @param {string} primaryUrl - Its primary's address
 * @param {string} [token] - The file with its token
 * @returns {string} The config as YAML.
 */
const nodeConfig = (primaryUrl, token = '/nowhere') =>
  `cluster:\n  mode: satellite\n  primaryUrl: ${primaryUrl}\n  nodeToken: file:${token}\n`;

/**
 * A server that is no Vespiary.
 *
 * @param {number} status - How it answers every request
 * @param {string} [body] - With what
 * @returns {Promise<{ url: string; asked: { request: string; authorization?: string; }[]; [Symbol.dispose]: () => void; }>} The server's URL and the requests it got.
 */
const otherServer = async (status, body) => {
  /** @type {{ request: string, authorization?: string }[]} */
  const asked = [];
  const server = createServer(({ method, url, headers }, response) => {
    asked.push({
      request: `${method} ${url}`,
      authorization: headers.authorization,
    });
    response.statusCode = status;
    response.end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());

  return {
    url: `http://127.0.0.1:${port}`,
    asked,
    [Symbol.dispose]: () => {
      server.close();
    },
  };
};

/**
 * @param {FakeMachine} machine - The machine
 * @returns {Promise<void>} Settles once the daemon has started.
 */
const started = machine =>
  waitUntil(
    async () => {
      const ran = await machine.record('ran');
      return ran.includes('closed');
    },
    { what: 'the machine to be set up' }
  );

describe('vespiary nodes add --ssh', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {Record<string, string>} */
  let way;
  /** @type {string} */
  let mine;
  /** @type {string} */
  let tarball;
  const resources = new AsyncDisposableStack();

  // As once its person allowed it from this machine. Again before each: these
  // set up more machines in a minute than a person does, and many refused
  // requests hold a token.
  beforeEach(() =>
    withStore(primary, store =>
      allowToken(store, mine, '127.0.0.1', Date.now())
    )
  );

  before(async () => {
    const temp = await tempDirectory('vsp-tarball-');
    const dir = resources.use(temp).path;
    const packed = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', dir],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, npm_config_cache: join(dir, 'cache') },
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    tarball = join(dir, Object.values(JSON.parse(packed))[0].filename);
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    const { id, token } = await primary.services.tokens.create({
      label: 'me',
      role: 'admin',
    });
    mine = id;
    way = { VESPIARY_URL: primary.url, VESPIARY_TOKEN: token };
  });

  after(async () => {
    await primary.stop();
    await resources.disposeAsync();
  });

  afterEach(async () => {
    mock.reset();
    await removeNodes();
  });

  const url = () => ['--join-url', primary.url];

  /**
   * The primary's other address.
   *
   * @returns {string} The other URL.
   */
  const moved = () => primary.url.replace('127.0.0.1', 'localhost');

  /**
   * Runs the command in the person's terminal.
   *
   * @param {FakeMachine} machine - The machine its ssh reaches
   * @param {string[]} [args] - More arguments
   * @param {Record<string, string>} [env] - The way to the primary
   * @param {string} [name] - The node's name
   * @returns {Promise<CliResult>} The command's result.
   */
  const add = (machine, args = url(), env = way, name = 'gpu-box') =>
    cli(['nodes', 'add', name, '--ssh', HOST, ...args], {
      env: { ...machine.env, ...env },
    });

  const liveCodes = async () => {
    const tokens = await primary.services.tokens.list({});
    return tokens.filter(token => token.role === 'node' && token.expiresAt);
  };

  const viewed = async () => {
    const response = await primary.adminFetch('/api/v1/cluster/status');
    /** @type {any} */
    const status = await response.json();
    return status.nodes.filter(
      (/** @type {any} */ node) => node.role === 'satellite'
    );
  };

  const removeNodes = async () => {
    const nodes = await viewed();
    for (const node of nodes) {
      await primary.services.nodes.remove(node.id, { by: 'test' });
    }
  };

  it('makes a node of a new machine, updates it, and takes it back once it was removed', async () => {
    await using machine = await newMachine({ tarball });
    // Ubuntu, without the profile Codex needs there.
    await writeFile(join(machine.dir, 'restricted'), '1\n');
    await probeFinds(
      machine,
      `s#/proc/sys/kernel/apparmor_restrict_unprivileged_userns#${machine.dir}/restricted#; s#/etc/apparmor.d/bwrap#${machine.dir}/profile#`
    );

    const added = await add(machine);

    const log = await machine.record('daemon.log');
    assert.equal(added.code, 0, `${added.stderr}\n${log}`);
    const [node] = await viewed();
    assert.equal(node.name, 'gpu-box');
    assert.equal(node.health, 'online');
    assert.equal(node.sameBuild, true);
    assert.deepEqual(node.capabilities, ['agents']);
    assert.match(added.stdout, /gpu-box is online/);
    assert.match(
      added.stdout,
      /ssh -t me@gpu-box\.example '~\/\.local\/bin\/vespiary install agents codex && ~\/\.local\/bin\/vespiary accounts add codex --cli-login --login'/
    );
    assert.match(added.stdout, /If its agents are not signed in/);
    assert.match(added.stderr, /jobs on gpu-box run as \w+.*sign-ins/);
    assert.match(
      added.stderr,
      /gets the Git login of each project it works on.*use a GitHub App/s
    );
    assert.match(added.stderr, /Codex.*AppArmor.*bare-metal\.md/s);

    // What keeps it running without a session, and after a reboot.
    const ran = await machine.record('ran');
    assert.ok(
      ran.indexOf('loginctl enable-linger') < ran.indexOf('npm install')
    );
    assert.match(ran, /systemctl --user enable .*vespiary\.service/);
    assert.match(ran, /start vespiary\.service\nclosed/);

    // The code went in on standard input, and is worthless by now.
    const token = await readFile(join(machine.data, 'node-token'), 'utf8');
    const shown = await machine.record('ps');
    // The secret may have underscores of its own.
    const secret = token.trim().split('_').slice(3).join('_');
    assert.ok(secret.length > 20);
    for (const text of [shown, added.stdout, added.stderr, log, ran]) {
      assert.doesNotMatch(text, /vsp_/);
      assert.ok(!text.includes(secret));
    }
    const codes = await liveCodes();
    assert.deepEqual(codes, []);

    // Its code is no longer the primary's.
    await appendFile(join(machine.installed, 'src/core/build.mjs'), '//\n');
    const own = await ownBuild();
    const changed = await computeBuild(machine.installed);
    assert.notEqual(changed, own);

    const updated = await add(
      machine,
      ['--join-url', moved(), '--capabilities', 'files'],
      way,
      'gpu-two'
    );

    assert.equal(updated.code, 0, updated.stderr);
    const build = await computeBuild(machine.installed);
    assert.equal(build, own);
    const [same, ...others] = await viewed();
    assert.deepEqual(others, []);
    assert.equal(same.id, node.id);
    assert.equal(same.sameBuild, true);
    assert.ok(same.startedAt > node.startedAt, 'the daemon was restarted');
    assert.equal(same.name, 'gpu-two');
    const config = await readFile(join(machine.data, 'config.yaml'), 'utf8');
    assert.ok(config.includes(`primaryUrl: ${moved()}\n`), config);
    assert.deepEqual(same.capabilities, ['agents']);
    assert.match(
      updated.stderr,
      /--capabilities.*only count when a machine joins.*nodes capabilities n_/s
    );
    const kept = await readFile(join(machine.data, 'node-token'), 'utf8');
    assert.equal(kept, token, 'and joined with the token it had');
    assert.doesNotMatch(updated.stdout, /accounts add/);
    assert.doesNotMatch(updated.stderr, /AppArmor|Git login/);

    await primary.services.tokens.revoke(
      token.split('_').slice(1, 3).join('_')
    );
    const renewed = await add(machine, ['--join-url', moved()]);

    assert.equal(renewed.code, 0, renewed.stderr);
    const other = await readFile(join(machine.data, 'node-token'), 'utf8');
    assert.notEqual(other, token);

    // Removed here. Somebody gave it a new token at the address it had, but
    // did not start it.
    await removeNodes();
    const { token: byHand } = await primary.services.tokens.create({
      label: 'by hand',
      role: 'node',
    });
    await writeFile(join(machine.data, 'node-token'), byHand);
    await using cleanup = new AsyncDisposableStack();
    const { settings } = primary.services;
    const swarm = await settings.get('swarm');
    cleanup.defer(async () => {
      await settings.update('swarm', {
        provider: swarm.provider,
        model: swarm.model,
      });
    });
    await settings.update('swarm', {
      provider: 'opencode',
      model: 'anthropic/claude-sonnet-5',
    });
    const again = await add(machine);

    assert.equal(again.code, 0, again.stderr);
    // OpenCode has no guided sign-in.
    assert.match(again.stdout, /accounts add opencode --cli-login'/);
    assert.doesNotMatch(again.stderr, /AppArmor/);
    const nodes = await viewed();
    assert.deepEqual(
      nodes.map((/** @type {any} */ item) => item.id),
      [node.id]
    );
  });

  it('goes through a real sshd', async t => {
    const sshd = await which('sshd', { PATH: '/usr/sbin:/usr/bin' });
    const client = await which('ssh', process.env);
    if (!sshd || !client) {
      t.skip('OpenSSH is not installed');
      return;
    }
    let port = 0;
    await using machine = await newMachine({
      tarball,
      ssh: async dir => {
        const free = createServer().listen(0, '127.0.0.1');
        await once(free, 'listening');
        ({ port } = /** @type {AddressInfo} */ (free.address()));
        free.close();
        for (const key of ['host', 'user']) {
          execFileSync('ssh-keygen', KEYGEN.concat(join(dir, key)));
        }
        const hostKey = await readFile(join(dir, 'host.pub'), 'utf8');
        await writeFile(join(dir, 'known'), `[127.0.0.1]:${port} ${hostKey}`);
        // The login shell's home is the real one: the machine's own folder
        // takes its place before anything runs.
        const shell = join(dir, 'session');
        await writeFile(
          shell,
          `#!/bin/sh\ncommand=$SSH_ORIGINAL_COMMAND\necho "agent: $SSH_AUTH_SOCK" >> ${dir}/sessions${session(dir)}\n`
        );
        await chmod(shell, 0o700);
        await writeFile(
          join(dir, 'sshd_config'),
          [
            'ListenAddress 127.0.0.1',
            `Port ${port}`,
            `HostKey ${dir}/host`,
            `AuthorizedKeysFile ${dir}/user.pub`,
            'PidFile none',
            'StrictModes no',
            'UsePAM no',
            `ForceCommand ${shell}`,
          ].join('\n')
        );
        await writeFile(
          join(dir, 'ssh_config'),
          [
            `Host ${HOST.split('@')[1]}`,
            'HostName 127.0.0.1',
            `Port ${port}`,
            `User ${execFileSync('id', ['-un'])}`,
            `IdentityFile ${dir}/user`,
            'IdentityAgent none',
            `UserKnownHostsFile ${dir}/known`,
            'GlobalKnownHostsFile /dev/null',
          ].join('\n')
        );
        return `echo "ssh $*" >> ${dir}/ps\nexec ${client} -F ${dir}/ssh_config -l "$(id -un)" "$@"`;
      },
    });
    const server = spawn(
      sshd,
      ['-D', '-e', '-f', `${machine.dir}/sshd_config`],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    let log = '';
    server.stderr.on('data', chunk => {
      log += String(chunk);
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    });
    await waitUntil(
      () => log.includes('Server listening') || server.exitCode !== null,
      { what: 'sshd' }
    );
    const closed = () =>
      waitUntil(() => /disconnect/i.test(log), {
        what: 'the connection to be closed',
      });
    // As root without its folder, or for a user without a login shell, sshd
    // runs no commands.
    const plain = await runCommand(
      join(machine.dir, 'terminal/bin/ssh'),
      ['--', 'gpu-box.example', 'true'],
      { env: machine.env }
    );
    if (plain.code !== 0) {
      t.skip(`sshd runs nothing for this user: ${log}${plain.stderr}`);
      return;
    }
    await closed();
    log = '';

    // What the person's config may ask for, and this must not take over. The
    // port to forward is in use, so asking for it would end the connection.
    const agent = createSocketServer().listen(join(machine.dir, 'agent'));
    cleanup.defer(() => {
      agent.close();
    });
    await once(agent, 'listening');
    await appendFile(
      join(machine.dir, 'ssh_config'),
      [
        '',
        `ForwardAgent ${machine.dir}/agent`,
        'RemoteCommand false',
        'ExitOnForwardFailure yes',
        `RemoteForward 127.0.0.1:${port} 127.0.0.1:1`,
      ].join('\n')
    );

    const added = await cli(
      [
        'nodes',
        'add',
        'gpu-box',
        '--ssh',
        'gpu-box.example',
        '--join-url',
        primary.url,
        '--capabilities',
        'files',
        '--json',
      ],
      { env: { ...machine.env, ...way } }
    );

    assert.equal(added.code, 0, `${added.stderr}\n${log}`);
    const [node] = await viewed();
    assert.equal(added.json().node.id, node.id);
    assert.equal(added.json().signIn, null, 'it runs no jobs');
    assert.doesNotMatch(added.stderr, /jobs on/);
    assert.equal(node.sameBuild, true);
    const logins = log.match(/Accepted publickey/g);
    assert.equal(logins?.length, 1, 'one sign-in for every step');
    const sessions = await machine.record('sessions');
    assert.match(sessions, /^(agent: \n)+$/, 'no session has their agent');
    await closed();
  });

  /**
   * @type {[string, RegExp, (machine: FakeMachine) => Promise<unknown>, (() => string[])?][]}
   */
  const stops = [
    [
      'ssh cannot sign in',
      /cannot open me@gpu-box\.example over SSH.*Permission denied \(publickey\)/s,
      machine => machine.has('unreachable'),
    ],
    [
      'Node.js is missing',
      /needs Node\.js 26\.13 or later/,
      machine => rm(join(machine.bin, 'node')),
    ],
    [
      'Node.js is too old',
      /has Node\.js 24\.9\.1.*26\.13 or later/s,
      machine => probeFinds(machine, 's/process\\.versions\\.node/"24.9.1"/'),
    ],
    [
      'the machine is no Linux',
      /runs darwin.*Linux/s,
      machine => probeFinds(machine, 's/process\\.platform/"darwin"/'),
    ],
    ['npm is missing', /no npm/, machine => rm(join(machine.bin, 'npm'))],
    ['git is missing', /no git/, machine => rm(join(machine.bin, 'git'))],
    [
      'the user has no service manager',
      /no systemd user services/,
      machine => machine.has('no-user-manager'),
    ],
    [
      'Vespiary runs there as a system service',
      /system service/,
      machine => machine.has('system-service'),
    ],
    [
      'the primary of the machine does not answer',
      /is set up for http:\/\/127\.0\.0\.1:59998.*another primary.*--join-url http:\/\/127\.0\.0\.1:59998.*set cluster\.primaryUrl in \S+\/config\.yaml on it to http:\/\/127/s,
      machine => machine.setUp(nodeConfig(NOWHERE)),
    ],
    [
      'the machine has a Vespiary of its own',
      /has a Vespiary of its own/,
      machine => machine.setUp('logLevel: info\n'),
    ],
    [
      'the machine has a Vespiary of its own that was a node once',
      /has a Vespiary of its own/,
      machine =>
        machine.setUp(nodeConfig(NOWHERE).replace('satellite', 'standalone')),
    ],
    [
      'the Vespiary of its own is where only its service says',
      /has a Vespiary of its own in \S+\/elsewhere/,
      async machine => {
        const units = join(machine.home, '.config/systemd/user');
        const folder = join(machine.home, 'elsewhere');
        await mkdir(units, { recursive: true });
        await writeFile(
          join(units, 'vespiary.service'),
          `[Service]\nEnvironment="VESPIARY_HOME=${folder}"\n`
        );
        await machine.setUp('logLevel: info\n', folder);
      },
    ],
    [
      'the machine cannot open the primary',
      /cannot open http:\/\/127\.0\.0\.1:59999 .*ECONNREFUSED.*--join-url/s,
      async () => {},
      () => ['--join-url', 'http://127.0.0.1:59999'],
    ],
    [
      'the address is plain http',
      /plain http.*without --ssh.*--insecure/s,
      async () => {},
      () => ['--join-url', 'http://10.1.2.3:7700'],
    ],
    [
      'lingering is refused',
      /Access denied.*loginctl enable-linger/s,
      machine => machine.has('linger-refused'),
    ],
    [
      'lingering does not stay on',
      /would stop when .* logs out/,
      machine => machine.has('linger-ignored'),
    ],
    [
      'it has no room for the package',
      /could not install Vespiary.*No space left on device/s,
      machine =>
        replace(
          machine,
          'mktemp',
          "echo 'mktemp: failed to create directory: No space left on device' >&2; exit 1"
        ),
    ],
    [
      'the connection drops while it takes the package',
      /a step on me@gpu-box\.example did not finish.*run the same command again/s,
      machine => machine.has('drops'),
    ],
    [
      'the connection drops during the install',
      /a step on me@gpu-box\.example did not finish: the connection was lost.*run the same command again/s,
      machine => machine.has('drops-later'),
    ],
    [
      'npm cannot install it',
      /could not install Vespiary.*EPERM/s,
      machine => machine.has('npm-fails'),
    ],
  ];

  for (const [what, says, breakIt, args = url] of stops) {
    it(`stops and leaves the machine as it was when ${what}`, async () => {
      await using machine = await newMachine({ tarball });
      await breakIt(machine);
      const untouched = await machine.files();

      const stopped = await add(machine, args());

      assert.equal(stopped.code, 1, stopped.stdout);
      assert.match(stopped.stderr, says);
      await assertUntouched(machine, untouched);
      const state = await readdir(machine.dir);
      assert.ok(!state.includes('linger'), 'lingering is off again');
      const left = await readdir(join(machine.dir, 'tmp'));
      assert.deepEqual(left, []);
      const ran = await machine.record('ran');
      assert.doesNotMatch(ran, /systemctl/);
      const codes = await liveCodes();
      assert.deepEqual(codes, []);
      const nodes = await viewed();
      assert.deepEqual(nodes, []);
    });
  }

  it('stops when another server answers at the address', async () => {
    await using other = await startTestDaemon({
      modules: [createClusterModule()],
    });
    await using machine = await newMachine({ tarball });

    const stopped = await add(machine, ['--join-url', other.url]);

    assert.equal(stopped.code, 1);
    assert.match(stopped.stderr, /is not this primary/);
    await assertUntouched(machine, {});
    const codes = await liveCodes();
    assert.deepEqual(codes, []);
  });

  it('gives nothing more to a server that lets everybody in', async () => {
    using server = await otherServer(
      200,
      JSON.stringify({ nodeId: 'n_any', role: 'node' })
    );
    await using machine = await newMachine({ tarball });

    const stopped = await add(machine, ['--join-url', server.url]);

    assert.equal(stopped.code, 1);
    assert.match(stopped.stderr, /is not this primary/);
    assert.deepEqual(
      server.asked.map(({ request }) => request),
      ['GET /api/v1/cluster/info']
    );
    await assertUntouched(machine, {});
    const codes = await liveCodes();
    assert.deepEqual(codes, []);
  });

  /**
   * Its node here, as before somebody changed the machine by hand.
   *
   * @param {FakeMachine} machine - The machine
   * @param {string} config - Its config by now
   * @param {string} token - What is in its node-token
   */
  const listed = async (machine, config, token) => {
    await machine.setUp(config);
    await writeFile(join(machine.data, 'node-token'), `${token}\n`);
    await primary.services.nodes.register({
      id: NODE_ID,
      name: 'gpu-box',
      role: 'satellite',
      version: '0.4.0',
    });
  };

  /**
   * Runs the command, which has to stop.
   *
   * @param {FakeMachine} machine - The machine
   * @param {string[]} args - More arguments
   * @returns {Promise<string>} What the command printed to stderr.
   */
  const refused = async (machine, args) => {
    const untouched = await machine.files();
    const stopped = await add(machine, args);

    assert.equal(stopped.code, 1, stopped.stdout);
    await assertUntouched(machine, untouched);
    const ran = await machine.record('ran');
    assert.doesNotMatch(ran, /npm install|systemctl/);
    const codes = await liveCodes();
    assert.deepEqual(codes, []);

    return stopped.stderr;
  };

  describe('when the machine is still listed here', () => {
    /** @type {TestDaemon} */
    let other;

    before(async () => {
      other = await startTestDaemon({ modules: [createClusterModule()] });
    });

    after(() => other.stop());

    it('leaves it alone when it joined another primary', async () => {
      await using machine = await newMachine({ tarball });
      const { id, token } = await other.services.tokens.create({
        label: 'moved',
        role: 'node',
      });
      const file = join(machine.data, 'node-token');
      await listed(machine, nodeConfig(other.url, file), token);

      for (const args of [[], url()]) {
        const says = await refused(machine, args);
        assert.ok(
          says.includes(`is a node of another primary (${other.url})`),
          says
        );
      }

      // That primary removed it since, so its token proves nothing.
      await other.services.tokens.revoke(id);
      const says = await refused(machine, url());
      assert.match(says, /another primary.*nodes rm n_elsewhere/s);
    });

    it('leaves it alone when its token is somewhere else', async () => {
      await using machine = await newMachine({ tarball });
      const file = join(machine.data, 'my-token');
      await listed(machine, nodeConfig(primary.url, file), 'old');

      const says = await refused(machine, []);

      assert.match(
        says,
        /keeps it somewhere else than \S+\/node-token.*nodes rm n_elsewhere/s
      );
    });

    it('never shows a new code to whoever has the address of its node', async () => {
      using server = await otherServer(401);
      await using machine = await newMachine({ tarball });
      const file = join(machine.data, 'node-token');
      await listed(machine, nodeConfig(server.url, file), 'old');

      for (const args of [[], url()]) {
        await refused(machine, args);
      }

      const shown = new Set(
        server.asked.map(({ authorization }) => authorization)
      );
      assert.deepEqual([...shown], ['Bearer old']);
    });

    it('updates it at the right address when a website has its old one', async () => {
      using server = await otherServer(200, '<!doctype html><p>For sale</p>');
      await using machine = await newMachine({ tarball });
      const { token } = await primary.services.tokens.create({
        label: 'gpu-box',
        role: 'node',
      });
      const file = join(machine.data, 'node-token');
      await listed(machine, nodeConfig(server.url, file), token);
      // The install comes after every check.
      await machine.has('npm-fails');

      const { stderr } = await add(machine);

      assert.match(stderr, /could not install Vespiary/);
    });

    it('gives it a new token at its address, however somebody wrote that', async () => {
      await using machine = await newMachine({ tarball });
      const file = join(machine.data, 'node-token');
      const byHand = moved().replace('localhost', 'LOCALHOST');
      await listed(machine, nodeConfig(byHand, file), 'old');
      // The install comes after every check.
      await machine.has('npm-fails');

      const { stderr } = await add(machine, ['--join-url', byHand]);

      assert.match(stderr, /could not install Vespiary/);
    });

    it('does not send a node on plain http to a join that would be refused', async () => {
      await using machine = await newMachine({ tarball });
      const { token } = await primary.services.tokens.create({
        label: 'gpu-box',
        role: 'node',
      });
      const file = join(machine.data, 'node-token');
      // Every address of this machine, which does not count as loopback.
      const plain = primary.url.replace('127.0.0.1', '0.0.0.0');
      await listed(machine, nodeConfig(plain, file), token);

      const says = await refused(machine, []);

      assert.match(says, /plain http.*update Vespiary on the machine itself/s);
      assert.doesNotMatch(says, /--insecure/);
    });
  });

  it('turns lingering off again on Ctrl-C during the install', async () => {
    await using machine = await newMachine({ tarball });
    await machine.has('npm-hangs');

    const adding = add(machine);
    await waitUntil(
      async () => {
        const ran = await machine.record('ran');
        return ran.includes('npm install');
      },
      { what: 'the install to start' }
    );
    process.emit('SIGINT');
    const stopped = await adding;

    assert.equal(stopped.code, 130);
    const state = await readdir(machine.dir);
    assert.ok(!state.includes('linger'));
    const codes = await liveCodes();
    assert.deepEqual(codes, []);
  });

  it('leaves lingering on when it was on before', async () => {
    await using machine = await newMachine({ tarball });
    await machine.has('linger');
    await machine.has('npm-fails');

    const failed = await add(machine);

    assert.equal(failed.code, 1);
    const state = await readdir(machine.dir);
    assert.ok(state.includes('linger'));
  });

  describe('before it connects', () => {
    /** @type {any} */
    let info;
    /** @type {string} */
    let old;
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(info));
    });

    before(async () => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = /** @type {AddressInfo} */ (server.address());
      old = `http://127.0.0.1:${port}`;
    });

    after(() => server.close());

    /** @type {[string, RegExp, Record<string, unknown>][]} */
    const refusals = [
      ['runs other code', /other code/, { build: '0123456789ab' }],
      ['knows no builds', /other code/, { build: undefined }],
      ['is a satellite', /satellite/, { mode: 'satellite' }],
      [
        'gave a token that may not add nodes',
        /only owners can add a node/,
        { role: 'observer' },
      ],
    ];

    for (const [what, says, more] of refusals) {
      it(`stops when the primary ${what}`, async () => {
        const build = await ownBuild();
        info = { role: 'admin', mode: 'standalone', build, ...more };
        await using machine = await newMachine({ tarball });

        const stopped = await add(machine, [], {
          VESPIARY_URL: old,
          VESPIARY_TOKEN: 'any',
        });

        assert.equal(stopped.code, 1);
        assert.match(stopped.stderr, says);
        const connected = await machine.record('ps');
        assert.equal(connected, '');
      });
    }

    it("says who should run it when the daemon's own user does", async () => {
      await using machine = await newMachine({ tarball });
      mock.method(/** @type {any} */ (process), 'getuid', () => 951);

      const stopped = await add(machine, [], {
        VESPIARY_SOCKET: primary.socket,
      });

      assert.equal(stopped.code, 1);
      assert.match(stopped.stderr, /your own SSH keys/);
      assert.match(
        stopped.stderr,
        /tokens create --for <your name> --allow owner/
      );
      assert.match(stopped.stderr, /VESPIARY_URL and VESPIARY_TOKEN/);
      const connected = await machine.record('ps');
      assert.equal(connected, '');
    });

    it('says how to reach the daemon when your user cannot open its socket', async () => {
      await using machine = await newMachine({ tarball });

      const stopped = await add(machine, [], {
        VESPIARY_SOCKET: join(machine.dir, 'closed.sock'),
      });

      assert.equal(stopped.code, 1);
      assert.match(stopped.stderr, /VESPIARY_URL and VESPIARY_TOKEN/);
      assert.doesNotMatch(stopped.stderr, /vespiary daemon/);
    });
  });

  it('leaves no code when the join fails, and works when it runs again', async () => {
    await using machine = await newMachine();
    await machine.has('broken-service');

    const failed = await add(machine);

    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /Job for vespiary\.service failed/);
    assert.match(failed.stderr, /again/);
    await cannotJoin(machine);

    // Where the daemon is a service of yours, its socket is your way in.
    mock.method(/** @type {any} */ (process), 'getuid', () => 1000);
    await machine.repair('broken-service');
    const added = await add(machine, [...url(), '--ttl', '30d'], {
      VESPIARY_SOCKET: primary.socket,
    });

    assert.equal(added.code, 0, added.stderr);
    const [{ expiresAt = null } = {}] = await liveCodes();
    const days = (Number(expiresAt) - Date.now()) / DAY_MS;
    assert.ok(days > 29 && days <= 30, `the node works for ${days} days`);
  });

  /** @param {FakeMachine} machine - A machine whose code has to be worthless */
  const cannotJoin = async machine => {
    const token = await readFile(join(machine.data, 'node-token'), 'utf8');
    const late = await primary.httpFetch('/api/v1/cluster/join', {
      method: 'POST',
      token: token.trim(),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'n_late', name: 'late', version: '0' }),
    });
    const answer = await late.text();
    assert.equal(late.status, 401, answer);
    assert.match(answer, /join code of this token was revoked/);
  };

  it('is one way or the other, over ssh or with a script', async () => {
    await using machine = await newMachine();
    const earlier = await liveCodes();
    const both = await add(machine, [...url(), '--script']);
    assert.equal(both.code, 1, both.stderr);
    assert.match(both.stderr, /--ssh .*cannot be used with .*--script/);
    const codes = await liveCodes();
    assert.deepEqual(codes, earlier, 'no code was made');
  });

  it('gives up on a node that never comes online', async () => {
    await using machine = await newMachine({ tarball });
    await machine.has('dead-service');
    mock.timers.enable({ apis: ['Date'], now: Date.now() });

    const adding = add(machine);
    await started(machine);
    const hurry = setInterval(() => mock.timers.tick(60_000), 100);
    const failed = await adding;
    clearInterval(hurry);

    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /did not come online/);
    assert.match(failed.stderr, /journalctl --user -u vespiary\.service/);
    await cannotJoin(machine);
  });

  it('takes the code back on Ctrl-C', async () => {
    await using machine = await newMachine({ tarball });
    await machine.has('dead-service');

    const adding = add(machine);
    await started(machine);
    process.emit('SIGINT');
    const stopped = await adding;

    assert.equal(stopped.code, 130);
    await cannotJoin(machine);
  });
});
