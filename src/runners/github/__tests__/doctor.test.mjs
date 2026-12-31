import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runnerDoctor } from '#runners/doctor.mjs';
import { runnerLayout } from '#runners/manifest.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { startFakeGithub } from '#test/fake-github.mjs';
import { createTestServices } from '#test/services.mjs';

import { githubInstallOptions, githubManifest } from '../install.mjs';
import { renderSlotCleanup, renderSlotCredential } from '../slot-scripts.mjs';
import { renderCiUnit } from '../units.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

describe('GitHub runner doctor', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;
  /** @type {Awaited<ReturnType<typeof startFakeGithub>>} */
  let fake;
  let free = 100 * 1024 ** 3;

  beforeEach(async () => {
    t = await createTestServices();
    dir = await mkdtemp(join(tmpdir(), 'vespiary-gha-doctor-'));
    fake = await startFakeGithub();
    fake.repos['acme/api'] = { private: true, visibility: 'private' };
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'ci',
      role: 'standalone',
      version: '0',
    });
    const manifest = githubManifest(
      githubInstallOptions(
        {
          maxSlots: 1,
          root: join(dir, 'root'),
          vespiaryHome: join(dir, 'home'),
          arch: 'x64',
        },
        null
      ),
      null
    );
    const path = join(dir, 'runners.json');
    await writeFile(path, JSON.stringify(manifest));
    await t.services.settings.update('runners', { manifest: path });
    await mkdir(join(dir, 'root', 'ci', 'cache'), { recursive: true });
    await writeFile(join(dir, 'root', 'ci', 'cache', 'current'), '2.339.1\n');
  });

  afterEach(async () => {
    await fake.close();
    await t.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Runs the doctor with the fake GitHub and host.
   *
   * @returns {Promise<Record<string, { ok: boolean, detail: string }>>} The
   * checks by name
   */
  const doctor = async () => {
    const result = await runnerDoctor(t.services, TEST_NODE_ID, {
      probe: async () => ({ ok: false, body: null, error: 'none' }),
      systemdVersion: async () => 255,
      polkitRules: async () => true,
      systemdDir: dir,
      github: { fetch, apiUrl: fake.url, webUrl: fake.url, now: Date.now },
      host: {
        diskFree: async () => free,
        workerAlive: async () => false,
        memoryOf: async () => null,
        ensureRunner: async () => '2.339.1',
      },
    });

    return Object.fromEntries(result.checks.map(item => [item.name, item]));
  };

  /**
   * Adds a GitHub pool on this node that should run.
   *
   * @returns {Promise<void>}
   */
  const runningPool = async () => {
    await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'ci',
      instances: 1,
      secret: 'github_pat_11AAAAAAAAAAAAAAAAAAAAAAAAAA',
      options: { scope: 'repo:acme/api' },
    });
    await t.services.runners.setDesired('ci', { desired: 'running' });
  };

  it('checks permissions, visibility, outbound access, disk and the cached runner', async () => {
    await runningPool();

    let checks = await doctor();
    assert.equal(checks['pool ci permissions']?.ok, true);
    assert.equal(checks['pool ci visibility']?.ok, true);
    assert.equal(checks['pool ci disk']?.ok, true);
    assert.equal(checks['pool ci runner version']?.ok, true);
    assert.ok(
      Object.keys(checks).some(name => /reaches 127\.0\.0\.1/.test(name))
    );
    assert.equal(checks['github install']?.ok, false);

    fake.repos['acme/api'] = { private: false, visibility: 'public' };
    free = 1024 ** 3;
    checks = await doctor();
    assert.equal(checks['pool ci visibility']?.ok, false);
    assert.match(checks['pool ci visibility']?.detail ?? '', /public/);
    assert.equal(checks['pool ci disk']?.ok, false);

    fake.force({
      match: /\/actions\/runners/,
      status: 403,
      body: { message: 'Resource not accessible' },
    });
    checks = await doctor();
    assert.match(
      checks['pool ci permissions']?.detail ?? '',
      /"Administration: read" \(repository\)/
    );
  });

  it('says when the cleanup is one of an earlier version', async () => {
    const manifest = githubManifest(
      githubInstallOptions(
        {
          maxSlots: 1,
          root: join(dir, 'root'),
          vespiaryHome: join(dir, 'home'),
          arch: 'x64',
        },
        null
      ),
      null
    );
    const cleanup = join(runnerLayout(manifest).ciBin, 'slot-cleanup');

    await mkdir(join(cleanup, '..'), { recursive: true });
    await writeFile(cleanup, '#!/bin/bash\nmark ok\n', { mode: 0o755 });
    const old = await doctor();
    assert.match(
      old['github slot-cleanup']?.detail ?? '',
      /run sudo vespiary install runners --kind github again/
    );

    await writeFile(cleanup, renderSlotCleanup(manifest));
    const current = await doctor();
    assert.equal(current['github slot-cleanup']?.ok, true);
    assert.equal(current['github slot-cleanup']?.detail, 'current');
  });

  it("says when root's slot-credential predates the daemon user named at install", async () => {
    const manifest = githubManifest(
      githubInstallOptions(
        {
          maxSlots: 1,
          root: join(dir, 'root'),
          vespiaryHome: join(dir, 'home'),
          arch: 'x64',
        },
        null
      ),
      null
    );
    const script = join(runnerLayout(manifest).ciBin, 'slot-credential');

    await runningPool();

    let checks = await doctor();
    assert.equal(checks['github slot-credential']?.ok, false);
    assert.match(checks['github slot-credential']?.detail ?? '', /missing/);

    await mkdir(runnerLayout(manifest).ciBin, { recursive: true });
    await writeFile(script, '#!/bin/bash\ndaemon=$(stat -c %u -- "$inbox")\n', {
      mode: 0o755,
    });
    checks = await doctor();
    assert.equal(checks['github slot-credential']?.ok, false);
    assert.match(
      checks['github slot-credential']?.detail ?? '',
      /install runners --kind github again/
    );

    await writeFile(script, renderSlotCredential(manifest, 'vespiary'));
    checks = await doctor();
    assert.equal(checks['github slot-credential']?.ok, true);
    assert.equal(checks['github registration token'], undefined);

    // A unit from before the registration got its own file, which root
    // deletes before the listener: a job could read the token.
    const unit = join(dir, 'vespiary-ci@.service');
    await writeFile(
      unit,
      renderCiUnit(manifest).replaceAll(/^.*\.register$\n/gm, '')
    );
    checks = await doctor();
    assert.equal(checks['github registration token']?.ok, false);
    assert.match(
      checks['github registration token']?.detail ?? '',
      /a persistent runner's job can read its registration token/
    );

    await writeFile(unit, renderCiUnit(manifest));
    checks = await doctor();
    assert.equal(checks['github registration token'], undefined);
    assert.equal(checks['github job hooks'], undefined);

    // A unit from before the hooks had a script extension.
    await writeFile(
      unit,
      renderCiUnit(manifest).replaceAll(
        /(job-(?:started|completed))\.sh$/gm,
        '$1'
      )
    );
    checks = await doctor();
    assert.equal(checks['github job hooks']?.ok, false);
    assert.match(
      checks['github job hooks']?.detail ?? '',
      /install runners --kind github again/
    );

    await writeFile(unit, renderCiUnit(manifest));
  });

  it('says when a pool has no credential', async () => {
    await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'ci',
      instances: 1,
      options: { scope: 'org:acme' },
    });

    const checks = await doctor();
    assert.match(checks['pool ci credential']?.detail ?? '', /none set/);
  });
});
