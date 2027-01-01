import assert from 'node:assert/strict';
import { access, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { AGENT_CLIS } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { KV_NAMESPACE, SUPERVISOR } from '../../constants.mjs';
import { rolloutReport } from '../../schemas.mjs';
import { requestPath } from '../../system-updates.mjs';
import { runRelease } from '../node.mjs';

/** @returns {{ id: string, from: string, version: string }} A new update */
const newUpdate = () => ({
  id: crypto.randomUUID(),
  from: VERSION,
  version: '999.0.0',
});

it('hands a release only to an installer that checks build provenance', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-release-'));
  const helper = join(dir.path, 'package-release.mjs');
  const started = join(dir.path, 'started');
  await writeFile(
    join(dir.path, 'systemctl'),
    `#!/bin/sh\necho "$*" >> '${started}'\n`,
    { mode: 0o755 }
  );
  const { env, send } = process;
  t.after(() => {
    process.env = env;
    process.send = send;
  });
  const clean = {
    TMPDIR: dir.path,
    HOME: dir.path,
    PATH: `${dir.path}:${AGENT_CLIS}:${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  process.env = clean;
  await using node = await startTestDaemon({ env: clean });
  const { ctx } = node.daemon;
  const path = requestPath(node.home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(helper, "import {} from './system-helper-node.mjs';");
  const refused = await runRelease(ctx, newUpdate(), helper);
  assert.equal(refused.state, 'failed');
  assert.match(
    refused.detail ?? '',
    /does not check build provenance: run `sudo vespiary install system-updates.*` on this node/
  );
  await assert.rejects(access(path), 'no request for the old helper');
  await assert.rejects(access(started), 'and it was not started');

  await writeFile(helper, "import {} from './release-provenance.mjs';");
  const taken = await runRelease(ctx, newUpdate(), helper);
  assert.equal(taken.state, 'installing', taken.detail);
  await access(path);
  await access(started);

  const sent = t.mock.fn(() => true);
  process.send = sent;
  // A supervisor from an older image says 1.
  process.env = { ...clean, VESPIARY_SUPERVISED: '1' };
  const old = await runRelease(ctx, newUpdate(), helper);
  assert.equal(old.state, 'failed');
  assert.match(old.detail ?? '', /pull a newer image/);
  assert.equal(sent.mock.callCount(), 0);

  process.env = { ...clean, VESPIARY_SUPERVISED: SUPERVISOR };
  const supervised = await runRelease(ctx, newUpdate(), helper);
  assert.equal(supervised.state, 'installing', supervised.detail);
  assert.equal(sent.mock.callCount(), 1);
});

it('updates a node whose Git is too old for the merge queue', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-release-'));
  const tools = {
    // Doctor probes the sandbox with `true`. No jobs run in this fixture.
    bwrap: 'for arg do :; done; test "$arg" = true',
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
  const PATH = `${dir.path}:${AGENT_CLIS}:${dirname(process.execPath)}:/usr/bin:/bin`;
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
