import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  mkdir,
  mkdtempDisposable,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { cli, fakeBin } from '#cli/__tests__/fixtures/cli.mjs';
import { createClient } from '#cli/client.mjs';
import { runDoctor } from '#cli/doctor/index.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createExecutorModule } from '#executor/index.mjs';
import { pushJob } from '#executor/push-job.mjs';
import { loadState } from '#executor/state.mjs';
import { createServices } from '#services/index.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { migrate } from '#store/migrate.mjs';
import { ISOLATED_GIT_ENV, TEST_KEY } from '#test/constants.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import {
  claudeStream,
  createSourceRepo,
  FAKE_AGENT,
  fakeReviewPath,
  git,
  waitForState,
} from '#test/executor.mjs';
import { ROOT } from '#test/repo.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { trackJobProcesses } from './upgrade-processes.mjs';

/** @import { Services } from '#services/types.d.ts' */

const tag = 'v0.3.0-rc.3';
const setupCommand = 'echo change >> changes.txt';

/**
 * Extracts a clean copy without changing the developer's worktree or Git
 * metadata. The two versions have the same direct runtime dependencies.
 *
 * @param {string} dir - Empty release directory
 */
async function extractRelease(dir) {
  const archive = join(dir, 'release.tar');
  const checkout = process.env.VESPIARY_GATE_REPO ?? ROOT;
  git(checkout, [
    '-c',
    `safe.directory=${checkout}`,
    'archive',
    '--output',
    archive,
    tag,
  ]);
  execFileSync('tar', ['-xf', archive], {
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeout: 30000,
  });
  await symlink(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return pathToFileURL(join(dir, 'src/'));
}

/**
 * Reports executor errors immediately, including missing legacy fields.
 *
 * @param {Services} services - Running daemon services
 * @param {string} id - Job to wait for
 */
async function succeeded(services, id) {
  const job = await waitForState(
    services,
    id,
    ['succeeded', 'failed', 'parked'],
    45000
  );
  assert.ok(job.state === 'succeeded', 'Expected successful job');
  return job;
}

/**
 * Leaves two detached agents alive and the other jobs waiting behind it.
 *
 * @param {Services} services - rc.3 services
 * @param {string} origin - Local bare repository
 * @param {string} pauseDir - Per-job pause markers
 */
async function populate(services, origin, pauseDir) {
  const { projects, queue, settings, requests, approvals } = services;
  const actor = { by: 'test' };
  for (const name of ['demo', 'local', 'auto']) {
    await projects.create({
      name,
      sourceKind: 'git',
      source: pathToFileURL(origin).href,
      pushBranches: name !== 'local',
      setupCommand,
    });
  }
  const work = /** @type {const} */ ({
    project: 'demo',
    prompt: 'Add a change.',
    provider: 'claude',
  });
  const saved = await queue.enqueue(
    { ...work, project: 'local', title: 'Save locally' },
    actor
  );
  const local = await succeeded(services, saved.id);
  assert.equal(local.metadata.pushed, false);
  assert.equal(local.metadata.repositoryIdentity, undefined);
  assert.equal(git(origin, ['branch', '--list', String(local.branch)]), '');
  const first = await queue.enqueue({ ...work, title: 'Feature' }, actor);
  const parent = await succeeded(services, first.id);
  assert.equal(
    parent.metadata.pushed,
    true,
    String(
      parent.metadata.gitError ?? 'Expected rc.3 to push the parent branch'
    )
  );

  const request = await requests.post({
    source: 'mcp',
    fromLabel: 'agent',
    text: 'Need help',
  });
  const approval = await approvals.create({
    kind: 'git.push',
    summary: 'Push change',
    requestedBy: 'test',
    timeoutSec: 600,
  });
  const account = await services.git.createAccount({
    label: 'work',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'test-token',
  });
  const profile = await services.git.createProfile({
    name: 'work',
    userName: 'Tester',
    userEmail: 'test@example.com',
  });

  // Keep the provider configuration stable while both old wrappers are live.
  // Refreshing their hook inputs here would interrupt the first wrapper.
  await settings.update('swarm', { maxConcurrentJobs: 0 });
  const running = await queue.enqueue(
    { ...work, project: 'auto', title: 'Sleeping' },
    actor
  );
  const offline = await queue.enqueue(
    { ...work, project: 'local', title: 'Sleeping locally' },
    actor
  );
  for (const job of [running, offline]) {
    await writeFile(join(pauseDir, job.id), '');
  }
  await settings.update('swarm', { maxConcurrentJobs: 2 });
  for (const job of [running, offline]) {
    await waitForState(services, job.id, ['running'], 45000);
    await waitUntil(
      () => Boolean(readFileSync(join(pauseDir, job.id), 'utf8')),
      {
        what: `sleeping rc.3 agent ${job.id}`,
      }
    );
  }
  await settings.update('swarm', { maxConcurrentJobs: 0 });
  const queued = await queue.enqueue({ ...work, title: 'Queued' }, actor);
  const continuation = { ...work, parentId: parent.id, baseRef: parent.branch };
  const review = await queue.enqueue(
    { ...continuation, title: 'Review', kind: 'review', mode: 'ro' },
    actor
  );
  assert.equal(review.metadata.reviewCommit, undefined);
  const fix = await queue.enqueue(
    { ...continuation, title: 'Fix', branch: `${parent.branch}-r1` },
    actor
  );
  const held = await queue.enqueue({ ...work, title: 'Held' }, actor);
  await queue.park(held.id, actor);
  for (const job of [queued, review, fix]) {
    const waiting = await services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
  }
  const active = await services.jobs.get(running.id);
  assert.equal(active.state, 'running');
  return {
    local,
    parent,
    running,
    offline,
    queued,
    review,
    fix,
    held,
    request,
    approval,
    account,
    profile,
  };
}

it(`upgrades ${tag} review limits without losing settings or projects`, async t => {
  await using release = await mkdtempDisposable(join(tmpdir(), 'rc-'));
  const src = await extractRelease(release.path);
  const previous = await import(
    new URL('__tests__/fixtures/services.mjs', src).href
  );
  await using old = await previous.createTestServices();
  const saved = await old.services.settings.update('swarm', {
    provider: 'claude',
    maxConcurrentJobs: 0,
    defaultMode: 'ro',
    review: { enabled: false, maxRounds: 12 },
  });
  const limits = [8, 12, 20];
  for (const maxRounds of limits) {
    await old.services.projects.create({
      name: `legacy-${maxRounds}`,
      sourceKind: 'path',
      source: '/srv/demo',
      providerOverrides: { review: { enabled: false, maxRounds } },
    });
  }
  await migrate(old.store);
  const { settings, projects, queue } = createServices({
    ...old,
    log: createLogger({ level: 'silent' }),
    secrets: createSecrets(TEST_KEY),
  });
  await t.test('preserves swarm settings and job defaults', async () => {
    const swarm = await settings.get('swarm');
    assert.partialDeepStrictEqual(swarm, {
      ...saved.value,
      review: { ...saved.value.review, paused: false, maxRounds: 12 },
    });
    const job = await queue.enqueue(
      { project: 'legacy-12', title: 'work', prompt: 'inspect' },
      { by: 'test' }
    );
    assert.equal(job.provider, 'claude');
    assert.equal(job.mode, 'ro');
  });
  await t.test('keeps legacy projects visible and editable', async () => {
    const listed = await projects.list();
    assert.equal(listed.length, limits.length);
    for (const limit of limits) {
      const project = await projects.get(`legacy-${limit}`);
      assert.deepEqual(project.providerOverrides.review, {
        enabled: false,
        maxRounds: limit,
      });
      const edited = await projects.update(project.id, {
        providerOverrides: { review: { maxRounds: 4 } },
      });
      assert.deepEqual(edited.providerOverrides.review, { maxRounds: 4 });
    }
  });
});

for (const driver of ['sqlite', 'postgres']) {
  it(
    `upgrades ${tag} mid-job on ${driver}`,
    {
      timeout: 120000,
      skip:
        driver === 'postgres' &&
        !PG_URL &&
        !process.env.CI &&
        'VESPIARY_TEST_PG_URL unset',
    },
    async t => {
      await using resources = new AsyncDisposableStack();
      let schema;
      if (driver === 'postgres') {
        assert.ok(PG_URL, 'CI requires VESPIARY_TEST_PG_URL');
        schema = await createTestSchema(PG_URL);
        resources.use(schema);
      }
      await using home = await tempDaemonHome('up-');
      const jobProcesses = trackJobProcesses(t, home.path);
      // Declared after the home, so detached jobs stop before it is removed.
      await using processes = new AsyncDisposableStack();
      processes.defer(() => jobProcesses.stop());
      await using release = await mkdtempDisposable(join(tmpdir(), 'rc-'));
      const src = await extractRelease(release.path);
      const { startDaemon: startPrevious } =
        /** @type {typeof import('#src/daemon.mjs')} */ (
          await import(new URL('daemon.mjs', src).href)
        );
      const origin = join(home.path, 'origin.git');
      const source = await createSourceRepo();
      try {
        git(source, ['clone', '--quiet', '--bare', source, origin]);
      } finally {
        await rm(source, { recursive: true, force: true });
      }
      const env = {
        PATH: process.env.PATH,
        HOME: home.path,
        TMPDIR: tmpdir(),
        ...ISOLATED_GIT_ENV,
        VESPIARY_HOME: home.path,
        VESPIARY_SOCKET: home.socket,
        VESPIARY_LISTEN_HOST: '127.0.0.1',
        VESPIARY_LISTEN_PORT: '0',
        ...(schema && { VESPIARY_STORE_URL: schema.url }),
      };
      const lines = join(home.path, 'lines');
      await writeFile(lines, claudeStream('Done.'));
      const pauseDir = join(home.path, 'paused');
      await mkdir(pauseDir);
      const config = join(home.path, 'config.yaml');
      await writeFile(
        config,
        JSON.stringify({
          seed: {
            settings: {
              orchestrator: { enabled: false },
              swarm: {
                provider: 'claude',
                maxConcurrentJobs: 2,
                // Detached automatic reviews can outlive the test home.
                review: { enabled: false },
              },
              executor: {
                launcher: 'detached',
                gitUser: { name: 'Upgrade test' },
              },
              providers: {
                claude: {
                  command: FAKE_AGENT,
                  env: {
                    FAKE_AGENT_LINES_FILE: lines,
                    FAKE_AGENT_PAUSE_DIR: pauseDir,
                  },
                },
                codex: { command: '/nonexistent/codex' },
                opencode: { command: '/nonexistent/opencode' },
                grok: { via: 'cli', command: '/nonexistent/grok' },
              },
            },
          },
        })
      );
      const options = {
        env,
        handleSignals: false,
        log: createLogger({ level: 'silent' }),
      };
      const other = join(home.path, 'other.git');
      const destination = pathToFileURL(origin).href;
      const changed = pathToFileURL(other).href;
      // rc.3's default executor reads process.env independently of the daemon.
      // Give its Git commands the fixture HOME so host signing settings stay out.
      const previousModules = /** @type {typeof import('#src/modules.mjs')} */ (
        await import(new URL('modules.mjs', src).href)
      );
      const previousExecutor =
        /** @type {typeof import('#executor/index.mjs')} */ (
          await import(new URL('executor/index.mjs', src).href)
        );
      const old = await startPrevious({
        ...options,
        modules: previousModules
          .createDefaultModules()
          .map(module =>
            module.name === 'executor'
              ? previousExecutor.createExecutorModule({ env })
              : module
          ),
      });
      let before;
      const previousReceipt = { person: 'Owner', version: 'earlier', at: 10 };
      const currentReceipt = {
        person: 'Owner',
        version: TERMS.grok.version,
        at: 11,
      };
      try {
        assert.equal(old.config.store.driver, driver);
        await old.ctx.services.kv.set(
          'integration.terms',
          'codex:install',
          previousReceipt
        );
        await old.ctx.services.kv.set(
          'integration.terms',
          'grok:install',
          currentReceipt
        );
        await old.ctx.services.accounts.create({
          provider: 'codex',
          label: 'unused',
          authKind: 'cli_login',
          enabled: false,
        });
        before = await populate(old.ctx.services, origin, pauseDir);
        const state = await loadState(old.ctx.paths, before.running.id);
        assert.ok(state?.workspace);
        assert.equal(state.workspace.repositoryIdentity, undefined);
        // Change both while the original agent is paused, before the new
        // daemon can relaunch it with refreshed Claude hooks.
        git(origin, ['clone', '--quiet', '--bare', origin, other]);
        await old.ctx.services.projects.update('auto', { source: changed });
        git(old.ctx.paths.repo('auto'), [
          'remote',
          'set-url',
          'origin',
          changed,
        ]);
      } finally {
        await old.stop();
        await jobProcesses.remember();
      }
      await rm(config);
      const prefix = join(home.path, 'installer');
      const bin = await fakeBin(prefix, {
        npm: 'exit 0',
        codex: 'echo 1.0.0',
        grok: 'echo 1.0.0',
      });
      const installed = await cli(
        [
          'install',
          'agents',
          'codex,grok',
          '--home',
          home.path,
          '--prefix',
          prefix,
          '--json',
        ],
        {
          env: { ...env, PATH: `${bin}:${env.PATH}` },
        }
      );
      assert.equal(installed.code, 0, installed.stderr);
      assert.match(installed.stderr, /Codex terms changed/);
      assert.doesNotMatch(installed.stderr, /Grok/);
      const reviewPath = await fakeReviewPath(home.path, setupCommand);
      const marker = join(pauseDir, before.running.id);
      const oldPid = readFileSync(marker, 'utf8');
      const current = await startDaemon({
        ...options,
        modules: createDefaultModules().map(module =>
          module.name === 'executor'
            ? createExecutorModule({
                env: { ...env, PATH: reviewPath },
                sampleCapacityHost: () =>
                  Promise.resolve({
                    memory: { total: 32 * 2 ** 30, available: 24 * 2 ** 30 },
                    psi: 0,
                    cpus: 2,
                    load: 0,
                  }),
              })
            : module
        ),
      });
      try {
        assert.equal(current.config.store.driver, driver);
        const services = current.ctx.services;
        await t.test(
          'keeps target receipts and requests review only on first use',
          async () => {
            const saved = await services.kv.get(
              'integration.terms',
              'codex:install'
            );
            const unchanged = await services.kv.get(
              'integration.terms',
              'grok:install'
            );
            assert.deepEqual(saved, previousReceipt);
            assert.deepEqual(unchanged, currentReceipt);
            const deferred = await services.kv.get(
              'integration.review',
              'codex:install'
            );
            assert.deepEqual(deferred, { version: TERMS.codex.version });
            const initial = await pendingReviews(services);
            assert.deepEqual(initial, []);
            await services.accounts.pick('grok');
            for (let attempt = 0; attempt < 2; attempt++) {
              await assert.rejects(
                services.accounts.pick('codex'),
                /terms acknowledgement/
              );
            }
            const reviews = await pendingReviews(services);
            assert.deepEqual(
              reviews.map(item => item.id),
              ['install:codex']
            );
          }
        );
        const {
          local,
          parent,
          running,
          offline,
          queued,
          review,
          fix,
          held,
          request,
          approval,
          account,
          profile,
        } = before;
        const owner = await services.people.create({
          name: 'Owner',
          roles: ['owner'],
        });
        await services.webSessions.addCredential({
          id: 'key',
          userLabel: 'Owner',
          personId: owner.id,
          publicKey: new Uint8Array([1]),
        });
        const session = await services.webSessions.create({
          credentialId: 'key',
          ttlMs: 60000,
        });
        /** @param {string} id - Legacy job */
        const recover = async id => {
          const response = await fetch(
            new URL(`/api/v1/jobs/${id}/recover-push`, current.url),
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                cookie: `${SESSION_COOKIE_INSECURE}=${session.sessionId}`,
                origin: new URL(current.url).origin,
              },
              body: JSON.stringify({ destination }),
            }
          );
          return response.status;
        };
        await t.test(
          'a paused legacy agent cannot auto-push to a replacement repository',
          async () => {
            // Hook refresh replaces the legacy wrapper on the same lease.
            // Releasing the original agent can race the stop request.
            await waitUntil(
              () => {
                const pid = readFileSync(marker, 'utf8');
                return pid !== '' && pid !== oldPid;
              },
              { what: 'replacement agent after hook refresh' }
            );
            await rm(marker);
            const done = await succeeded(services, running.id);
            assert.equal(done.attempts, 0);
            assert.equal(done.metadata.committed, true);
            assert.equal(done.metadata.pushed, false);
            assert.ok(
              String(done.metadata.gitError).includes('recover-push'),
              'Expected recovery instructions'
            );
            assert.equal(
              git(other, ['branch', '--list', String(done.branch)]),
              ''
            );
          }
        );
        await t.test(
          'a running local-only legacy job remains recoverable',
          async () => {
            await rm(join(pauseDir, offline.id));
            const done = await succeeded(services, offline.id);
            assert.equal(done.metadata.repositoryIdentity, undefined);
            assert.equal(done.metadata.pushed, false);
            await assert.rejects(
              pushJob(current.ctx, offline.id),
              /recover-push/
            );
            const sent = await recover(offline.id);
            assert.equal(sent, 200);
            assert.equal(
              git(origin, ['rev-parse', String(done.branch)]),
              done.metadata.commit
            );
            const entries = await services.audit.list({
              action: 'job.recover-push',
            });
            assert.equal(entries[0]?.target, offline.id);
          }
        );
        await services.settings.update('swarm', { maxConcurrentJobs: 1 });
        await succeeded(services, queued.id);
        await t.test(
          'runs the legacy review at the parent commit',
          async () => {
            const reviewed = await succeeded(services, review.id);
            assert.equal(reviewed.baseRef, parent.branch);
            const checkout = current.ctx.paths.worktree('demo', review.id);
            assert.equal(
              git(checkout, ['rev-parse', 'HEAD']),
              parent.metadata.commit
            );
          }
        );
        const fixed = await succeeded(services, fix.id);
        assert.equal(fixed.branch, `${parent.branch}-r1`);
        assert.ok(fixed.metadata.pushed === true, 'Fix push failed');
        assert.equal(fixed.autopilot, undefined);
        assert.equal(
          git(origin, ['rev-parse', `${fixed.branch}^`]),
          parent.metadata.commit
        );
        await t.test(
          'changing project and clone together cannot authorize a saved legacy commit',
          async () => {
            const clone = current.ctx.paths.repo('local');
            await services.projects.update('local', { source: changed });
            git(clone, ['remote', 'set-url', 'origin', changed]);
            assert.equal(
              git(clone, ['cat-file', '-t', String(local.metadata.commit)]),
              'commit'
            );
            await assert.rejects(
              pushJob(current.ctx, local.id),
              /recover-push/
            );
            const refused = await recover(local.id);
            assert.equal(refused, 409);
            assert.equal(
              git(other, ['branch', '--list', String(local.branch)]),
              ''
            );
            await services.projects.update('local', { source: destination });
            git(clone, ['remote', 'set-url', 'origin', destination]);
            const sent = await recover(local.id);
            assert.equal(sent, 200);
            assert.equal(
              git(origin, ['rev-parse', String(local.branch)]),
              local.metadata.commit
            );
          }
        );
        const parked = await services.jobs.get(held.id);
        assert.equal(parked.state, 'parked');
        const open = await services.requests.get(request.id);
        assert.equal(open.status, 'open');
        const pending = await services.approvals.get(approval.ref);
        assert.equal(pending.state, 'pending');
        const restored = await services.git.getAccount(account.id);
        const secret = await services.secrets.resolve(restored.secretRef);
        assert.ok(
          secret === 'test-token',
          'Git credential failed to round-trip'
        );
        const identity = await services.git.getProfile(profile.id);
        assert.equal(identity.userEmail, profile.userEmail);
        const executor = await services.settings.get('executor');
        assert.equal(executor.gitUser.name, 'Upgrade test');
        const checks = await runDoctor({
          env,
          client: async () =>
            createClient({ kind: 'socket', socket: current.socket }),
        });
        assert.ok(
          checks.some(check => check.id === 'store' && check.status === 'ok')
        );
        assert.ok(
          checks.every(check => check.status !== 'fail'),
          'Doctor reported a failure'
        );
      } finally {
        await current.stop();
      }
    }
  );
}
