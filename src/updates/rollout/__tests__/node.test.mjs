import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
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
import { awaitHealth } from '../../package-release.mjs';
import { rolloutReport } from '../../schemas.mjs';
import { requestPath } from '../../system-updates.mjs';
import { runRelease } from '../node.mjs';

for (const worker of [
  'old Git',
  'packaged Codex worker with denied proc mount',
]) {
  it(`writes a healthy upgrade marker for ${worker}`, async t => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-release-'));
    const procProbe = join(dir.path, 'proc-probe');
    const tools = {
      bwrap:
        worker === 'old Git'
          ? 'exit 0'
          : `
case "$*" in
  *"--proc /proc"*)
    : > ${shellQuote(procProbe)}
    echo "bwrap: Can't mount proc on /proc: Operation not permitted" >&2
    exit 1 ;;
  *"--unshare-user"*"/bin/true") exit 0 ;;
  *) exit 2 ;;
esac`,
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
    const report = await runRelease(ctx, task);
    assert.equal(report.state, 'checking', report.detail);
    assert.equal(report.detail, undefined);
    // The watchdog keeps the new version when it finds this file.
    await access(`${path}.${id}.ok`);
    if (worker !== 'old Git') {
      await access(procProbe);
      await awaitHealth(path, id);
      await writeFile(
        join(dir.path, 'bwrap'),
        "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n"
      );
      const failedId = crypto.randomUUID();
      await ctx.services.kv.set(KV_NAMESPACE, 'dispatched', failedId);
      const failed = await runRelease(ctx, { ...task, id: failedId });
      assert.equal(failed.state, 'checking');
      assert.match(failed.detail ?? '', /vespiary doctor failed/);
      await assert.rejects(
        awaitHealth(path, failedId),
        /Doctor or smoke lease failed/
      );
      return;
    }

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
