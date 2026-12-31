import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  access,
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { shellQuote } from '#core/shell.mjs';
import { VERSION } from '#core/version.mjs';
import { spawnLauncher } from '#executor/__tests__/fixtures/agent-launcher.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { ROOT } from '#test/repo.mjs';
import { socketPath } from '#test/socket.mjs';

import { KV_NAMESPACE } from '../../constants.mjs';
import { activatePackage, awaitHealth } from '../../package-release.mjs';
import { rolloutReport } from '../../schemas.mjs';
import { requestPath } from '../../system-updates.mjs';
import { runRelease } from '../node.mjs';

const workers = /** @type {const} */ ([
  'old Git',
  'denied proc mount',
  'mismatched PID namespace',
  'denied UID map',
]);
for (const worker of workers) {
  it(`checks package activation health with ${worker}`, async t => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-release-'));
    const procProbe = join(dir.path, 'proc-probe');
    const reviewFailures = {
      'denied proc mount':
        "bwrap: Can't mount proc on /proc: Operation not permitted",
      'mismatched PID namespace': '/proc/self does not match the PID namespace',
    };
    let bwrap;
    if (worker === 'old Git') {
      bwrap = 'exit 0';
    } else if (worker === 'denied UID map') {
      bwrap = "echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1";
    } else {
      bwrap = `
case "$*" in
  *"--proc /proc"*)
    : > ${shellQuote(procProbe)}
    echo ${shellQuote(reviewFailures[worker])} >&2
    exit 1 ;;
  *"--unshare-pid"*"--tmpfs /proc --remount-ro /proc"*)
    : > ${shellQuote(join(dir.path, 'empty-proc'))}
    exit 0 ;;
  *"--unshare-user"*"-- /bin/true") exit 0 ;;
  *) exit 2 ;;
esac`;
    }
    const tools = {
      bwrap,
      git: 'echo "git version 2.39.5"',
      claude: 'echo "2.1.352 (Claude Code)"',
      codex: 'echo "codex-cli 0.150.0"',
    };
    for (const [name, line] of Object.entries(tools)) {
      const script = `#!/bin/sh\n${line}\n`;
      await writeFile(join(dir.path, name), script, { mode: 0o755 });
    }
    const { env } = process;
    t.after(() => {
      process.env = env;
    });
    const PATH = `${dir.path}:${dirname(process.execPath)}:/usr/bin:/bin`;
    const clean = {
      TMPDIR: dir.path,
      HOME: dir.path,
      OPENAI_API_KEY: 'test',
      PATH,
    };
    let agentEnv = {};
    if (worker !== 'old Git') {
      const socket = socketPath(dir.path, 'agent.sock');
      const server = createServer(connection => {
        const child = spawnLauncher(
          connection,
          [
            join(ROOT, 'bin/vespiary.mjs'),
            'exec-wrapper',
            '--socket',
            '--home',
            dir.path,
          ],
          'inherit',
          { env: clean }
        );
        child.once('spawn', () => connection.destroy());
      });
      server.listen(socket);
      await once(server, 'listening');
      t.after(() => server.close());
      agentEnv = {
        VESPIARY_AGENT_USER: 'fake-agent',
        VESPIARY_AGENT_SOCKET: socket,
      };
    }
    process.env = { ...clean, ...agentEnv };
    await using node = await startTestDaemon({
      env: { ...clean, ...agentEnv },
    });
    const { ctx } = node.daemon;
    await ctx.services.settings.update('swarm', { provider: 'codex' });
    const id = crypto.randomUUID();
    await ctx.services.kv.set(KV_NAMESPACE, 'dispatched', id);
    const path = requestPath(node.home);
    await mkdir(dirname(path), { recursive: true });
    const task = { id, from: '0.0.1', version: VERSION };
    if (worker !== 'old Git') {
      const current = join(dir.path, 'current');
      const staged = join(dir.path, 'staged');
      const previous = join(dir.path, 'previous');
      await mkdir(current);
      await mkdir(staged);
      await writeFile(join(current, 'version'), task.from);
      await writeFile(join(staged, 'version'), task.version);
      const failure = await activatePackage(
        { root: current, staged, previous },
        async () => {
          const report = await runRelease(ctx, task);
          assert.equal(report.state, 'checking');
          if (worker === 'denied UID map') {
            assert.match(report.detail ?? '', /vespiary doctor failed/);
            await access(`${path}.${id}.failed`);
          } else {
            assert.equal(report.detail, undefined);
            await access(procProbe);
            if (worker === 'denied proc mount') {
              await access(join(dir.path, 'empty-proc'));
            } else {
              await assert.rejects(access(join(dir.path, 'empty-proc')), {
                code: 'ENOENT',
              });
            }
            await access(`${path}.${id}.ok`);
            await assert.rejects(access(`${path}.${id}.failed`), {
              code: 'ENOENT',
            });
          }
        },
        () => awaitHealth(path, id),
        async () => {}
      );
      const version = await readFile(join(current, 'version'), 'utf8');
      if (worker === 'denied UID map') {
        assert.match(failure ?? '', /Doctor or smoke lease failed/);
        assert.equal(version, task.from);
        await assert.rejects(access(previous), { code: 'ENOENT' });
      } else {
        assert.equal(failure, null);
        assert.equal(version, task.version);
        await access(previous);
      }
      return;
    }

    const report = await runRelease(ctx, task);
    assert.equal(report.state, 'checking', report.detail);
    assert.equal(report.detail, undefined);
    await access(`${path}.${id}.ok`);

    await t.test(
      'reports a long health error within the rollout schema',
      async subtest => {
        subtest.mock.method(ctx.services.leases, 'acquire', () => {
          throw new Error('Health check failed '.repeat(50));
        });
        const failed = await runRelease(ctx, task);
        assert.equal(failed.state, 'checking');
        await access(`${path}.${id}.failed`);
        assert.match(failed.detail ?? '', /^Error: Health check failed/);
        assert.equal(rolloutReport.safeParse(failed).success, true);
      }
    );
  });
}
