import assert from 'node:assert/strict';
import { access, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { shellQuote } from '#core/shell.mjs';
import { VERSION } from '#core/version.mjs';
import { PROC_SCRIPT } from '#executor/sandbox-probe.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { KV_NAMESPACE } from '../../constants.mjs';
import { rolloutReport } from '../../schemas.mjs';
import { requestPath } from '../../system-updates.mjs';
import { runRelease } from '../node.mjs';

it('updates a node whose Git is too old for the merge queue', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-release-'));
  const tools = {
    // Only accept the namespace probe. No jobs run in this fixture.
    bwrap: `for arg do :; done; test "$arg" = ${shellQuote(PROC_SCRIPT)}`,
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
  process.env = clean;
  await using node = await startTestDaemon({ env: clean });
  const { ctx } = node.daemon;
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
