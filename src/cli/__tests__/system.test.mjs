import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { CLI_ENTRY, systemdQuote } from '#core/shell.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import {
  AGENTS,
  parseAgentList,
  planAgentInstall,
} from '#providers/install-plan.mjs';
import { runInstallerScript } from '#providers/installer-download.mjs';
import { runAgentInstall } from '#providers/installers.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { useFixtureUmask } from '#test/host.mjs';

import { commandTree, completionScript } from '../completion.mjs';
import { buildProgram } from '../index.mjs';
import { processIo } from '../io.mjs';
import { installService } from '../service.mjs';
import { which } from '../system.mjs';
import {
  defaultServicePath,
  renderSocketUnit,
  renderUnit,
  socketListenStream,
  unitPath,
} from '../systemd.mjs';
import { cli, fakeBin, tempDir } from './fixtures/cli.mjs';

/** @import { Command } from 'commander' */

const execFileAsync = promisify(execFile);
const listen = { host: '127.0.0.1', port: 7700 };

it('ignores directories when looking for executables', async t => {
  const { dir, cleanup } = await tempDir();
  t.after(cleanup);
  const path = join(dir, 'tool');
  await mkdir(path);
  const direct = await which(path, {});
  const fromPath = await which('tool', { PATH: dir });
  assert.equal(direct, null);
  assert.equal(fromPath, null);
});

describe('systemd unit', () => {
  it('renders a user unit that keeps jobs alive across restarts', () => {
    const unit = renderUnit({
      scope: 'user',
      home: '/home/alice/.vespiary',
      userHome: '/home/alice',
      nodePath: '/opt/node/bin/node',
      entry: '/opt/vespiary/bin/vespiary.mjs',
    });
    assert.match(
      unit,
      /^ExecStart=\/opt\/node\/bin\/node \/opt\/vespiary\/bin\/vespiary\.mjs daemon$/m
    );
    assert.match(
      unit,
      /^Environment="VESPIARY_HOME=\/home\/alice\/\.vespiary"$/m
    );
    assert.match(
      unit,
      /^Environment="PATH=\/opt\/node\/bin:\/home\/alice\/\.local\/bin:/m
    );
    assert.match(unit, /^KillMode=process$/m);
    assert.match(unit, /^UMask=0077$/m);
    assert.match(unit, /^WantedBy=default\.target$/m);
    assert.doesNotMatch(unit, /^User=/m);
    assert.doesNotMatch(unit, /VESPIARY_CONFIG/);
  });

  it('renders a system unit with the account and a custom config', () => {
    const unit = renderUnit({
      scope: 'system',
      home: '/var/lib/vespiary',
      configFile: '/etc/vespiary/config.yaml',
      user: 'vespiary',
      userHome: '/var/lib/vespiary',
    });
    assert.match(unit, /^User=vespiary$/m);
    assert.match(unit, /^Group=vespiary$/m);
    assert.match(
      unit,
      /^Environment="VESPIARY_CONFIG=\/etc\/vespiary\/config\.yaml"$/m
    );
    assert.match(unit, /^WantedBy=multi-user\.target$/m);
    assert.ok(unit.includes(systemdQuote(CLI_ENTRY)));
    assert.doesNotMatch(
      unit,
      /VESPIARY_AGENT_USER/,
      'no agent user unless its launcher is installed'
    );
    assert.match(unit, /^UMask=0077$/m);
  });

  it('runs jobs as the agent user only when asked to, with a group-open umask', () => {
    const unit = renderUnit({
      scope: 'system',
      home: '/var/lib/vespiary',
      user: 'vespiary',
      userHome: '/var/lib/vespiary',
      agentUser: 'vespiary-agent',
    });
    assert.match(unit, /^Environment="VESPIARY_AGENT_USER=vespiary-agent"$/m);
    assert.match(unit, /^UMask=0007$/m);
  });

  it('quotes and escapes systemd values', () => {
    assert.equal(systemdQuote('/usr/bin/node'), '/usr/bin/node');
    assert.equal(systemdQuote('/opt/my app/node'), '"/opt/my app/node"');
    assert.equal(systemdQuote('/x/100%'), '/x/100%%');
    assert.equal(systemdQuote('/x/$HOME'), '"/x/$$HOME"');
    assert.equal(
      defaultServicePath('/h', '/usr/bin/node').split(':')[0],
      '/usr/bin'
    );
  });

  it('holds the listen address in vespiary.socket when systemd can bind it', () => {
    assert.equal(
      socketListenStream({ host: '127.0.0.1', port: 7700 }),
      '127.0.0.1:7700'
    );
    assert.equal(
      socketListenStream({ host: 'localhost', port: 7700 }),
      '127.0.0.1:7700'
    );
    assert.equal(socketListenStream({ host: '::1', port: 80 }), '[::1]:80');
    assert.equal(
      socketListenStream({ host: '0.0.0.0', port: 7700 }),
      '0.0.0.0:7700'
    );
    assert.equal(socketListenStream({ host: 'box.lan', port: 7700 }), null);
    assert.equal(socketListenStream({ host: '127.0.0.1', port: 0 }), null);

    const socket = renderSocketUnit('127.0.0.1:7700');
    assert.match(socket, /^ListenStream=127\.0\.0\.1:7700$/m);
    assert.match(socket, /^WantedBy=sockets\.target$/m);
    assert.doesNotMatch(socket, /BindIPv6Only/);
    assert.match(renderSocketUnit('[::]:7700'), /^BindIPv6Only=both$/m);
  });

  it('makes the daemon unit require its socket only when there is one', () => {
    const options = {
      scope: /** @type {const} */ ('system'),
      home: '/var/lib/vespiary',
      user: 'vespiary',
      userHome: '/var/lib/vespiary',
    };
    const withSocket = renderUnit({ ...options, socket: true });
    assert.match(withSocket, /^Requires=vespiary\.socket$/m);
    assert.match(withSocket, /^After=vespiary\.socket$/m);
    assert.match(
      withSocket,
      /^After=network-online\.target postgresql\.service$/m
    );
    assert.doesNotMatch(renderUnit(options), /vespiary\.socket/);
  });

  it('places user units under XDG_CONFIG_HOME', () => {
    assert.equal(
      unitPath('user', { XDG_CONFIG_HOME: '/c' }),
      '/c/systemd/user/vespiary.service'
    );
    assert.equal(
      unitPath('user', { HOME: '/h' }),
      '/h/.config/systemd/user/vespiary.service'
    );
    assert.equal(
      unitPath('system', {}),
      '/etc/systemd/system/vespiary.service'
    );
    assert.equal(
      unitPath('user', { XDG_CONFIG_HOME: '/c' }, 'vespiary.socket'),
      '/c/systemd/user/vespiary.socket'
    );
  });
});

describe('install service', () => {
  useFixtureUmask();
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {Record<string, string>} */
  let env;
  const log = () => join(temp.dir, 'systemctl.log');

  before(async () => {
    temp = await tempDir();
    const bin = await fakeBin(temp.dir, {
      systemctl: `echo "$@" >> "${join(temp.dir, 'systemctl.log')}"`,
    });
    env = {
      PATH: `${bin}:${SYSTEM_PATH}`,
      XDG_CONFIG_HOME: join(temp.dir, 'config'),
      HOME: temp.dir,
    };
  });
  after(async () => {
    await temp.cleanup();
  });

  it('keeps the config file that the installed unit names', async () => {
    const own = join(temp.dir, 'own-config');
    const bin = await fakeBin(own, { systemctl: 'exit 0' });
    const target = {
      ...env,
      XDG_CONFIG_HOME: own,
      PATH: `${bin}:${env.PATH}`,
    };
    const home = join(temp.dir, 'own-data');
    const config = join(temp.dir, 'own 50%.yaml');
    await writeFile(config, `home: ${home}\nlisten:\n  port: 7711\n`);
    /**
     * @param {string[]} args - More arguments
     * @returns {Promise<string | undefined>}
     */
    const install = async (...args) => {
      const result = await cli(
        ['install', 'service', '--systemd-user', '--no-start', ...args],
        { env: target }
      );
      assert.equal(result.code, 0, result.stderr);
      const unit = await readFile(unitPath('user', target), 'utf8');

      return /^Environment="VESPIARY_CONFIG=(.*)"$/m.exec(unit)?.[1];
    };
    const named = config.replace('%', '%%');

    const first = await install('--config', config);
    const again = await install();
    const sameHome = await install('--home', home);
    const otherHome = await install('--home', join(temp.dir, 'other'));
    assert.deepEqual(
      [first, again, sameHome, otherHome],
      [named, named, named, undefined]
    );
  });

  it('reads the unquoted home used by the packaged systemd unit', async () => {
    const config = join(temp.dir, 'packaged');
    const target = { ...env, XDG_CONFIG_HOME: config };
    await mkdir(join(config, 'systemd', 'user'), { recursive: true });
    const home = join(temp.dir, 'data');
    await writeFile(
      unitPath('user', target),
      `[Service]\nEnvironment=VESPIARY_HOME=${home}\n`
    );
    const result = await cli(
      ['install', 'service', '--systemd-user', '--print'],
      { env: target }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(`VESPIARY_HOME=${home}`));
  });

  it('records a changed version silently when reinstalling the service', async t => {
    const target = await startTestDaemon({ modules: [] });
    t.after(() => target.stop());
    const config = join(temp.dir, 'upgrade');
    const bin = await fakeBin(config, { systemctl: 'exit 0' });
    const key = 'codex:install';
    const { kv } = target.services;
    await kv.set('integration.terms', key, { version: 'old' });
    const result = await cli(
      [
        'install',
        'service',
        '--home',
        target.home,
        '--systemd-user',
        '--no-start',
        '--json',
      ],
      { env: { ...env, XDG_CONFIG_HOME: config, PATH: `${bin}:${env.PATH}` } }
    );
    assert.equal(result.code, 0, result.stderr);
    const previous = await kv.get('integration.terms', key);
    assert.deepEqual(previous, { version: 'old' });
    const deferred = await kv.get('integration.review', key);
    assert.ok(deferred.version);
    const notices = await pendingReviews(target.services);
    assert.deepEqual(notices, []);
  });

  it('prints the unit without touching the system', async () => {
    const result = await cli(
      [
        'install',
        'service',
        '--systemd-user',
        '--print',
        '--home',
        join(temp.dir, 'home'),
      ],
      {
        env,
      }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^\[Unit\]/);
    assert.match(
      result.stdout,
      new RegExp(`VESPIARY_HOME=${join(temp.dir, 'home')}`)
    );
    await assert.rejects(
      stat(join(temp.dir, 'config', 'systemd', 'user', 'vespiary.service'))
    );
  });

  it('starts Node.js through the link on PATH, so a Node.js update reaches the unit', async () => {
    const links = join(temp.dir, 'node-link');
    await mkdir(links, { recursive: true });
    await symlink(process.execPath, join(links, 'node'));

    const result = await cli(
      [
        'install',
        'service',
        '--systemd-user',
        '--print',
        '--home',
        join(temp.dir, 'home'),
      ],
      { env: { ...env, PATH: `${links}:${env.PATH}` } }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.includes(`\nExecStart=${join(links, 'node')} `),
      result.stdout
    );
    assert.ok(
      result.stdout.includes(`\nEnvironment="PATH=${links}:`),
      result.stdout
    );
  });

  it('writes, enables and starts a user unit, then reports it unchanged', async () => {
    const home = join(temp.dir, 'home');
    const first = await installService({ scope: 'user', home, listen, env });
    assert.equal(first.file, 'created');
    assert.deepEqual(first.systemctl, {
      ok: true,
      steps: [
        'systemctl --user daemon-reload',
        'systemctl --user enable vespiary.socket vespiary.service',
        'systemctl --user stop vespiary.service',
        'systemctl --user restart vespiary.socket',
        'systemctl --user start vespiary.service',
      ],
    });
    const written = await readFile(first.path, 'utf8');
    assert.equal(written, first.unit);
    assert.match(written, /^Requires=vespiary\.socket$/m);
    assert.equal(first.socket?.file, 'created');
    const socket = await readFile(
      join(temp.dir, 'config', 'systemd', 'user', 'vespiary.socket'),
      'utf8'
    );
    assert.equal(socket, first.socket?.unit);
    assert.match(socket, /^ListenStream=127\.0\.0\.1:7700$/m);
    const mode = await stat(first.path);
    assert.equal(mode.mode & 0o777, 0o644);

    const second = await cli(
      ['install', 'service', '--systemd-user', '--no-start', '--json'],
      { env }
    );
    assert.equal(second.code, 0, second.stderr);
    const report = second.json();
    assert.equal(report.file, 'unchanged');
    assert.equal(report.socket.file, 'unchanged');
    assert.deepEqual(report.systemctl.steps, [
      'systemctl --user daemon-reload',
      'systemctl --user enable vespiary.socket vespiary.service',
    ]);
    const calls = await readFile(log(), 'utf8');
    assert.equal(calls.trim().split('\n').length, 7);
  });

  it('prints the socket unit with --print socket, and refuses a bad --print', async () => {
    const home = join(temp.dir, 'print-home');
    const socket = await cli(
      ['install', 'service', '--systemd-user', '--print', 'socket'],
      { env: { ...env, VESPIARY_HOME: home } }
    );
    assert.equal(socket.code, 0, socket.stderr);
    assert.match(socket.stdout, /^\[Unit\]/);
    assert.match(socket.stdout, /^ListenStream=127\.0\.0\.1:7700$/m);

    const moved = await cli(
      ['install', 'service', '--systemd-user', '--print', 'socket'],
      {
        env: {
          ...env,
          VESPIARY_HOME: home,
          VESPIARY_LISTEN_HOST: '::',
          VESPIARY_LISTEN_PORT: '8800',
        },
      }
    );
    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /^ListenStream=\[::\]:8800$/m);

    const named = await cli(
      ['install', 'service', '--systemd-user', '--print', 'socket'],
      { env: { ...env, VESPIARY_HOME: home, VESPIARY_LISTEN_HOST: 'box.lan' } }
    );
    assert.notEqual(named.code, 0);
    assert.match(named.stderr, /no socket unit/);

    const bad = await cli(
      ['install', 'service', '--systemd-user', '--print', 'timer'],
      { env: { ...env, VESPIARY_HOME: home } }
    );
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /--print takes service or socket/);
  });

  it('restarts only the daemon when the socket unit is unchanged', async () => {
    const home = join(temp.dir, 'restart-home');
    await installService({ scope: 'user', home, listen, env, start: false });
    const moved = await installService({
      scope: 'user',
      home: join(temp.dir, 'restart-home-2'),
      listen,
      env,
    });
    assert.equal(moved.file, 'updated');
    assert.equal(moved.socket?.file, 'unchanged');
    assert.deepEqual(moved.systemctl?.steps.slice(2), [
      'systemctl --user start vespiary.socket',
      'systemctl --user restart vespiary.service',
    ]);
  });

  it('runs without a socket unit when systemd cannot bind listen.host, and points at a stale one', async () => {
    const result = await installService({
      scope: 'user',
      home: join(temp.dir, 'named-home'),
      listen: { host: 'box.lan', port: 7700 },
      env,
    });
    assert.equal(result.socket, null);
    assert.doesNotMatch(result.unit, /vespiary\.socket/);
    assert.deepEqual(result.systemctl?.steps, [
      'systemctl --user daemon-reload',
      'systemctl --user enable vespiary.service',
      'systemctl --user restart vespiary.service',
    ]);
    assert.ok(
      result.hints.some(hint =>
        hint.includes('systemctl --user disable --now vespiary.socket')
      )
    );
  });

  it('explains how to install a system unit instead of escalating', async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    await assert.rejects(
      installService({
        scope: 'system',
        home: join(temp.dir, 'home'),
        listen,
        env,
      }),
      /needs root\. Run this as root to also install the agent launcher, or: vespiary install service --systemd-system --print \| sudo tee/
    );
  });

  it('names the agent user in a system unit only once its user and launcher socket exist', async () => {
    const me = userInfo().username;
    const home = join(temp.dir, 'system-home');
    const bare = await installService({
      scope: 'system',
      print: true,
      user: me,
      home,
      listen,
      env,
    });
    assert.doesNotMatch(bare.unit, /VESPIARY_AGENT_USER/);
    assert.ok(
      bare.hints.some(hint => hint.includes('docs/security.md#agent-user'))
    );

    const bin = await fakeBin(join(temp.dir, 'agent-ready'), {
      getent: 'echo "vespiary-agent:x:990:990::/nonexistent:/usr/sbin/nologin"',
      systemctl: 'echo loaded',
    });
    const ready = await installService({
      scope: 'system',
      print: true,
      user: me,
      home,
      listen,
      env: { ...env, PATH: `${bin}:${SYSTEM_PATH}` },
    });
    assert.match(
      ready.unit,
      /^Environment="VESPIARY_AGENT_USER=vespiary-agent"$/m
    );
    assert.match(ready.unit, /^UMask=0007$/m);
    assert.deepEqual(ready.hints, []);
  });

  it('reports a failing systemctl as a hint, not a crash', async () => {
    const bin = await fakeBin(join(temp.dir, 'broken'), {
      systemctl: 'echo "Failed to connect to bus" >&2; exit 1',
    });
    const result = await installService({
      scope: 'user',
      home: join(temp.dir, 'other-home'),
      listen,
      env: { ...env, PATH: `${bin}:${SYSTEM_PATH}` },
    });
    assert.equal(result.systemctl?.ok, false);
    assert.equal(result.systemctl?.detail, 'Failed to connect to bus');
    assert.ok(result.hints.some(hint => hint.includes('vespiary daemon')));
  });
});

describe('install agents', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  before(async () => {
    temp = await tempDir();
  });
  after(async () => {
    await temp.cleanup();
  });

  it('parses agent lists with pinned versions', () => {
    assert.deepEqual(parseAgentList(['claude', 'codex@0.177.3']), [
      { name: 'claude', version: 'latest' },
      { name: 'codex', version: '0.177.3' },
    ]);
    assert.throws(() => parseAgentList(['cursor']), /unknown agent "cursor"/);
    assert.throws(() => parseAgentList(['codex@;rm -rf']), /invalid version/);
  });

  it('accepts the stable channel only where the vendor publishes one', () => {
    assert.deepEqual(parseAgentList(['claude@stable']), [
      { name: 'claude', version: 'stable' },
    ]);
    for (const name of ['codex', 'opencode', 'grok']) {
      assert.throws(
        () => parseAgentList([`${name}@stable`]),
        /invalid version stable/
      );
    }
  });

  it('passes a pinned version the way each native script reads it', () => {
    const steps = planAgentInstall(
      parseAgentList(['claude@2.1.346', 'opencode@2.5.1', 'grok@1.0.106']),
      {
        method: 'native',
        prefix: '/p',
        env: { HOME: '/h' },
      }
    );
    assert.deepEqual(
      steps.map(step => step.args),
      [['2.1.346'], ['--version', '2.5.1'], ['1.0.106']]
    );
  });

  it('plans npm and native installs with the official packages', () => {
    const npm = planAgentInstall(
      parseAgentList(['claude', 'codex', 'opencode', 'grok@1.0.106']),
      {
        method: 'npm',
        prefix: '/p',
        env: { HOME: '/h' },
      }
    );
    assert.deepEqual(
      npm.map(step => step.args.at(-1)),
      [
        '@anthropic-ai/claude-code@latest',
        '@openai/codex@latest',
        '@opencode/cli@latest',
        '@xai-official/grok@1.0.106',
      ]
    );
    assert.deepEqual(npm[0]?.args.slice(0, 4), [
      'install',
      '--global',
      '--prefix',
      '/p',
    ]);
    // npm 12 blocks install scripts; each agent's own package may run its
    // (Claude Code, Grok and OpenCode fetch their binary there), no others.
    assert.deepEqual(
      npm.map(step =>
        step.args.filter(arg => arg.startsWith('--allow-scripts'))
      ),
      [
        ['--allow-scripts=@anthropic-ai/claude-code'],
        ['--allow-scripts=@openai/codex'],
        ['--allow-scripts=@opencode/cli'],
        ['--allow-scripts=@xai-official/grok'],
      ]
    );
    const native = planAgentInstall(parseAgentList(['claude@2.1.346']), {
      method: 'native',
      prefix: '/p',
      env: { HOME: '/h' },
    });
    assert.deepEqual(native[0], {
      agent: 'claude',
      method: 'native',
      command: 'bash',
      args: ['2.1.346'],
      script: AGENTS.claude.native,
      binDir: '/h/.local/bin',
    });
    assert.throws(
      () =>
        planAgentInstall(parseAgentList(['codex']), {
          method: 'native',
          prefix: '/p',
          env: {},
        }),
      /no official install script/
    );
  });

  it('prints the plan with --print', async () => {
    const result = await cli(
      [
        'install',
        'agents',
        'claude,grok',
        '--prefix',
        join(temp.dir, 'prefix'),
        '--print',
      ],
      {
        env: { HOME: temp.dir },
      }
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /npm install --global --prefix \S+ --no-fund --no-audit --allow-scripts=@anthropic-ai\/claude-code @anthropic-ai\/claude-code@latest/
    );
    assert.match(result.stdout, /@xai-official\/grok@latest/);
    const json = await cli(
      [
        'install',
        'agents',
        'opencode',
        '--method',
        'native',
        '--print',
        '--json',
        '--prefix',
        '/p',
      ],
      {
        env: { HOME: temp.dir },
      }
    );
    assert.equal(json.json().steps[0].script, AGENTS.opencode.native);
  });

  it('installs through npm and verifies the binary answers --version', async t => {
    const daemon = await startTestDaemon({
      modules: [createIntegrationsModule()],
    });
    t.after(() => daemon.stop());
    const prefix = join(temp.dir, 'prefix');
    const bin = await fakeBin(temp.dir, {
      npm: [
        '[ "$NODE_DISABLE_COMPILE_CACHE" = 1 ] || exit 1',
        'while [ "$1" != "--prefix" ]; do shift; done',
        'mkdir -p "$2/bin"',
        `printf '#!/bin/sh\\necho "0.177.3"\\n' > "$2/bin/codex"`,
        'chmod +x "$2/bin/codex"',
        'echo "added 1 package" >> "$2/npm.log"',
      ].join('\n'),
    });
    const env = { HOME: temp.dir, PATH: `${bin}:${SYSTEM_PATH}` };
    const target = { ...env, VESPIARY_SOCKET: daemon.socket };
    const terms = await cli(['terms', 'codex', '--json'], { env: target });
    const refused = await cli(
      ['install', 'agents', 'codex', '--prefix', prefix, '--json'],
      { env }
    );
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(terms.json().codex.version));
    const result = await cli(
      [
        'install',
        'agents',
        'codex',
        '--accept-terms',
        '--prefix',
        prefix,
        '--json',
      ],
      { env: target }
    );
    assert.equal(result.code, 0, result.stderr);
    const entries = await daemon.services.audit.list({
      action: 'integration.terms',
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].data.version, terms.json().codex.version);
    assert.ok(entries[0].data.challengeId);
    const update = [
      'install',
      'agents',
      'codex',
      '--prefix',
      prefix,
      '--home',
      daemon.home,
      '--json',
    ];
    const caller = { ...env, VESPIARY_HOME: temp.dir };
    const repeated = await cli(update, { env: caller });
    assert.equal(repeated.code, 0, repeated.stderr);
    await daemon.services.kv.set('integration.terms', 'codex:install', {
      version: 'old',
    });
    const changed = await cli(update, { env: caller });
    assert.equal(changed.code, 0, changed.stderr);
    assert.match(changed.stderr, /terms changed.*dashboard/);
    const unused = await pendingReviews(daemon.services);
    assert.deepEqual(unused, []);
    await assert.rejects(
      daemon.services.accounts.pick('codex'),
      /terms acknowledgement/
    );
    const pending = await pendingReviews(daemon.services);
    assert.ok(pending.some(item => item.id === 'install:codex'));
    const review = await cli(['terms', 'codex', '--json'], { env: target });
    const { challengeId, termsVersion } = review.json().codex;
    const renewed = await daemon.adminFetch(
      '/api/v1/integrations/install%3Acodex/terms',
      {
        method: 'POST',
        body: { challengeId, termsVersion, accepted: true },
      }
    );
    assert.equal(renewed.status, 200);
    const afterReview = await pendingReviews(daemon.services);
    assert.ok(!afterReview.some(item => item.id === 'install:codex'));
    const current = await cli(update, { env: caller });
    assert.equal(current.code, 0, current.stderr);
    const reviews = await daemon.services.audit.list({
      action: 'integration.terms',
    });
    assert.equal(reviews.length, 2);
    const [agent] = result.json().agents;
    assert.equal(agent.ok, true);
    assert.equal(agent.version, '0.177.3');
    assert.equal(agent.binary, join(prefix, 'bin', 'codex'));
    assert.match(agent.login, /codex login/);
  });

  it('fails when the installer fails', async () => {
    const bin = await fakeBin(join(temp.dir, 'failing'), {
      npm: "echo 'E404 not found' >&2; exit 1",
    });
    const steps = planAgentInstall(parseAgentList(['opencode']), {
      method: 'npm',
      prefix: join(temp.dir, 'p2'),
      env: {},
    });
    const [result] = await runAgentInstall(steps, {
      env: { HOME: temp.dir, PATH: `${bin}:${SYSTEM_PATH}` },
    });
    assert.equal(result?.ok, false);
    assert.equal(result?.error, 'E404 not found');
  });

  it('runs a vendor script only when every hop is https', async t => {
    const marker = join(temp.dir, 'script-ran');
    const script = `#!/bin/sh\ntouch '${marker}'\n`;
    const env = { PATH: SYSTEM_PATH };
    /** @type {Record<string, string>} */
    let redirects = {};
    const fetched = t.mock.method(
      globalThis,
      'fetch',
      async (/** @type {string} */ url) =>
        redirects[url]
          ? new Response(null, {
              status: 302,
              headers: { location: redirects[url] },
            })
          : new Response(script)
    );

    redirects = {
      'https://example.com/install.sh': 'http://mitm.example/install.sh',
      'http://mitm.example/install.sh': 'https://attacker.example/install.sh',
    };
    const dipped = await runInstallerScript(
      'https://example.com/install.sh',
      [],
      env
    );
    assert.match(String(dipped.error), /redirected off https/);
    assert.deepEqual(
      fetched.mock.calls.map(call => call.arguments[0]),
      ['https://example.com/install.sh']
    );

    const plain = await runInstallerScript(
      'http://example.com/install.sh',
      [],
      env
    );
    assert.match(String(plain.error), /not an https URL/);
    assert.equal(fetched.mock.callCount(), 1);

    redirects = { 'https://example.com/install.sh': '/install.sh' };
    const looped = await runInstallerScript(
      'https://example.com/install.sh',
      [],
      env
    );
    assert.match(String(looped.error), /redirected more than/);
    const ran = await stat(marker).catch(() => null);
    assert.equal(ran, null);

    redirects = {
      'https://example.com/install.sh': 'https://downloads.example/install.sh',
    };
    const result = await runInstallerScript(
      'https://example.com/install.sh',
      [],
      env
    );
    assert.equal(result.code, 0, result.stderr);
    await stat(marker);
  });
});

describe('shell completion', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  before(async () => {
    temp = await tempDir();
  });
  after(async () => {
    await temp.cleanup();
  });

  it('lists visible commands and hides internal ones', () => {
    const tree = commandTree(buildProgram(processIo()));
    const names = new Set(tree.map(node => node.path));
    for (const expected of [
      'queue add',
      'config set',
      'messaging pair',
      'install agents',
      'init',
    ]) {
      assert.ok(names.has(expected), expected);
    }
    for (const hidden of ['gate', 'exec-wrapper', 'sign', 'signer serve']) {
      assert.ok(!names.has(hidden), hidden);
    }
  });

  it('describes every visible command and argument in its help', () => {
    /** @type {string[]} */
    const missing = [];
    /** @param {Command} command @param {string} path */
    const walk = (command, path) => {
      for (const sub of command.commands) {
        const name = `${path} ${sub.name()}`.trim();
        if (/** @type {any} */ (sub)._hidden) {
          continue;
        }
        if (!sub.description()) {
          missing.push(name);
        }
        for (const argument of sub.registeredArguments) {
          if (!argument.description) {
            missing.push(`${name} <${argument.name()}>`);
          }
        }
        walk(sub, name);
      }
    };
    walk(buildProgram(processIo()), '');
    assert.deepEqual(missing, []);
  });

  it('prints scripts that the shells accept', async () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      const result = await cli(['install', 'completion', shell]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /vespiary/);
      assert.equal(
        result.stdout,
        completionScript(buildProgram(processIo()), /** @type {any} */ (shell))
      );
    }
    const bash = await cli(['install', 'completion', 'bash']);
    const file = join(temp.dir, 'completion.bash');
    await writeFile(file, bash.stdout);
    const { stdout } = await execFileAsync('bash', [
      '-c',
      `source "${file}"; COMP_WORDS=(vespiary queue a); COMP_CWORD=2; _vespiary; printf '%s\\n' "\${COMPREPLY[@]}"`,
    ]);
    assert.ok(stdout.split('\n').includes('add'), stdout);
    const unknown = await cli(['install', 'completion', 'tcsh']);
    assert.notEqual(unknown.code, 0);
  });
});

describe('vespiary in a pipeline', () => {
  it('ends quietly when the reader closes the pipe early', async () => {
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, 'install', 'completion', 'zsh'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    child.stdout.destroy();
    /** @type {string[]} */
    const stderr = [];
    child.stderr.on('data', chunk => stderr.push(String(chunk)));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(stderr.join(''), '');
  });
});
