import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtempDisposable, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createExecutorModule } from '#executor/index.mjs';
import { laneFor } from '#git/queue-policy.mjs';
import { createServices } from '#services/index.mjs';
import { may } from '#services/permissions.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { openStore } from '#store/index.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { ISOLATED_GIT_ENV } from '#test/constants.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import {
  claudeStream,
  createSourceRepo,
  FAKE_AGENT,
  git,
  waitForState,
} from '#test/executor.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { trackJobProcesses } from './upgrade-processes.mjs';
import { extractRelease } from './upgrade-release.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

const tag = 'v0.3.0-rc.4';
const lastMigration = '042_personal_context_owners';
const queueOn = { review: { maxRounds: 5 }, mergeQueue: { enabled: true } };
const head = 'a'.repeat(40);

const log = createLogger({ level: 'silent' });
const sampleCapacityHost = () =>
  Promise.resolve({
    memory: { total: 32 * 2 ** 30, available: 24 * 2 ** 30 },
    psi: 0,
    cpus: 2,
    load: 0,
  });

/** @param {Store} store - Open store */
async function appliedMigrations(store) {
  const rows = await store.all('SELECT id FROM schema_migrations ORDER BY id');
  return rows.map(row => String(row.id));
}

/** @param {unknown} value - SQLite text or a PostgreSQL value */
const json = value => (typeof value === 'string' ? JSON.parse(value) : value);

/**
 * Leaves work in each state an upgrade has to carry over.
 *
 * @param {Services} services - rc.4 services
 * @param {string} source - Repository URL
 * @param {string} pauseDir - Per-job pause markers
 * @param {typeof laneFor} find - Where rc.4 stores a merge queue
 */
async function populate(services, source, pauseDir, find) {
  const actor = { by: 'test' };
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    setupCommand: 'echo change >> changes.txt',
    providerOverrides: { review: { maxRounds: 5 } },
  });
  const work = /** @type {const} */ ({
    project: 'demo',
    prompt: 'Add a change.',
    provider: 'claude',
  });
  const first = await services.queue.enqueue({ ...work, title: 'Done' }, actor);
  const done = await waitForState(services, first.id, ['succeeded'], 45000);
  assert.equal(done.metadata.pushed, true, String(done.metadata.gitError));

  await services.settings.update('swarm', { maxConcurrentJobs: 0 });
  const running = await services.queue.enqueue(
    { ...work, title: 'Running' },
    actor
  );
  await writeFile(join(pauseDir, running.id), '');
  await services.settings.update('swarm', { maxConcurrentJobs: 1 });
  await waitForState(services, running.id, ['running'], 45000);
  await waitUntil(
    () => Boolean(readFileSync(join(pauseDir, running.id), 'utf8')),
    { what: 'the paused rc.4 agent' }
  );
  await services.settings.update('swarm', { maxConcurrentJobs: 0 });

  const queued = await services.queue.enqueue(
    { ...work, title: 'Queued' },
    actor
  );
  const held = await services.queue.enqueue({ ...work, title: 'Held' }, actor);
  await services.queue.park(held.id, actor);
  const request = await services.requests.post({
    source: 'mcp',
    fromLabel: 'agent',
    text: 'Need help',
  });
  const approval = await services.approvals.create({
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
  await services.nodes.register({
    id: 'satellite-1',
    name: 'satellite-1',
    role: 'satellite',
    version: '0.3.0-rc.4',
  });
  // Its queue is on only once the upgraded daemon runs.
  const demo = await services.projects.get('demo');
  const { key: lane } = await find(
    { services },
    { ...demo, providerOverrides: queueOn }
  );
  // rc.4 kept one record per enrollment, so a requeued job could appear twice.
  await services.kv.set('merge.queue', lane, {
    key: lane,
    project: done.projectId,
    name: 'demo',
    base: 'main',
    paused: true,
    automatic: true,
    entries: [
      { id: done.id, state: 'waiting', reviewedAt: 1, inspected: true },
      { id: done.id, state: 'waiting', reviewedAt: 2, inspected: true },
    ],
  });
  const roles = /** @type {const} */ (['owner', 'approver', 'observer']);
  for (const role of roles) {
    await services.people.create({ name: role, roles: [role] });
  }
  await services.people.create({ name: 'second owner', roles: ['owner'] });
  await services.people.create({
    name: 'limited',
    roles: ['member'],
    permissions: { actions: ['queue'], projects: ['demo'], chats: ['dm'] },
  });
  const people = await services.people.list();
  return {
    done,
    running,
    queued,
    held,
    request,
    approval,
    account,
    people,
    lane,
  };
}

/**
 * What everybody may do where, as a version answers it.
 *
 * @param {Pick<Services, 'people'>} services - Its services
 * @param {typeof may} ask - Its own check
 * @returns {Promise<Record<string, string[]>>} The answers by name
 */
async function rightsOf({ people }, ask) {
  const everyone = await people.list();
  const actions = /** @type {const} */ (['ask', 'request', 'approve', 'queue']);
  const places = [
    undefined,
    null,
    { id: 'p_demo', name: 'demo' },
    { id: 'p_other', name: 'other' },
  ];
  return Object.fromEntries(
    everyone.map(person => [
      person.name,
      places.flatMap(project =>
        actions
          .filter(action => ask(person, action, { project }))
          .map(action => `${action} ${project?.name ?? project}`)
      ),
    ])
  );
}

/**
 * Records an open and a closed review loop the way rc.4 stored them, without
 * the mode it ran in.
 *
 * @param {Store} store - rc.4 store
 * @param {{ open: string, closed: string }} jobs - Jobs to review
 */
async function recordReviews(store, { open, closed }) {
  for (const [id, status] of [
    [open, 'needs owner'],
    [closed, 'stopped'],
  ]) {
    const data = { workId: id, history: [{ head, verdict: 'approved' }] };
    await store.run(
      'UPDATE jobs SET review_status = ?, review_data = ? WHERE id = ?',
      [status, JSON.stringify(data), id]
    );
  }
}

for (const driver of ['sqlite', 'postgres']) {
  it(
    `upgrades a ${tag} store on ${driver}`,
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
      /** @type {Awaited<ReturnType<typeof createTestSchema>> | undefined} */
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
      const src = await extractRelease(release.path, tag);
      /** @param {string} path - Module in the rc.4 source */
      const previous = path => import(new URL(path, src).href);
      // rc.4 also refuses agent hooks below a shared folder such as /tmp.
      const hookHost = await previous('__tests__/fixtures/hook-host.mjs');
      hookHost.mockHookHost();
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
                maxConcurrentJobs: 1,
                // Detached automatic reviews can outlive the test home.
                review: { enabled: false, maxRounds: 6 },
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
      /**
       * Starts a daemon whose executor sees only the fixture environment.
       *
       * @param {typeof startDaemon} start - This version's daemon
       * @param {typeof createDefaultModules} modules - Its modules
       * @param {typeof createExecutorModule} executor - Its executor
       */
      const boot = (start, modules, executor) =>
        start({
          env,
          handleSignals: false,
          log,
          modules: modules().map(module =>
            module.name === 'executor'
              ? executor({ env, sampleCapacityHost })
              : module
          ),
        });
      const { startDaemon: startPrevious } = await previous('daemon.mjs');
      const previousModules = await previous('modules.mjs');
      const previousExecutor = await previous('executor/index.mjs');
      const old = await boot(
        startPrevious,
        previousModules.createDefaultModules,
        previousExecutor.createExecutorModule
      );
      const oldPolicy = await previous('git/queue-policy.mjs');
      let before;
      try {
        assert.equal(old.config.store.driver, driver);
        before = await populate(
          old.ctx.services,
          pathToFileURL(origin).href,
          pauseDir,
          oldPolicy.laneFor
        );
      } finally {
        await old.stop();
        await jobProcesses.remember();
      }
      await rm(config);
      // The daemon owns its SQLite file, so open the store only between runs.
      const open = () =>
        openStore({
          driver: /** @type {'sqlite' | 'postgres'} */ (driver),
          ...(schema
            ? { url: schema.url }
            : { path: join(home.path, 'vespiary.db') }),
        });
      const stored = open();
      try {
        const applied = await appliedMigrations(stored);
        assert.equal(applied.at(-1), lastMigration);
        await recordReviews(stored, {
          open: before.done.id,
          closed: before.held.id,
        });
      } finally {
        await stored.close();
      }

      const { done, running, queued, held, request, approval, account, lane } =
        before;
      const current = await boot(
        startDaemon,
        createDefaultModules,
        createExecutorModule
      );
      try {
        const { services } = current.ctx;
        await t.test('keeps settings, overrides and records', async () => {
          const swarm = await services.settings.get('swarm');
          assert.partialDeepStrictEqual(swarm, {
            provider: 'claude',
            maxConcurrentJobs: 0,
            review: { enabled: false, maxRounds: 6, convergence: 'converge' },
          });
          const project = await services.projects.get('demo');
          assert.partialDeepStrictEqual(project.providerOverrides, {
            review: { maxRounds: 5 },
          });
          const finished = await services.jobs.get(done.id);
          assert.equal(finished.state, 'succeeded');
          assert.equal(finished.metadata.commit, done.metadata.commit);
          const parked = await services.jobs.get(held.id);
          assert.equal(parked.state, 'parked');
          const asked = await services.requests.get(request.id);
          assert.equal(asked.status, 'open');
          const pending = await services.approvals.get(approval.ref);
          assert.equal(pending.state, 'pending');
          const saved = await services.git.getAccount(account.id);
          const secret = await services.secrets.resolve(saved.secretRef);
          assert.ok(
            secret === 'test-token',
            'Git credential failed to round-trip'
          );
          const satellite = await services.nodes.get('satellite-1');
          assert.equal(satellite.version, '0.3.0-rc.4');
        });
        await t.test('changes nothing of what people may do', async () => {
          const { may: mayBefore } = await previous('services/permissions.mjs');
          const rights = await rightsOf(services, may);
          const rightsBefore = await rightsOf(
            /** @type {any} */ ({ people: { list: () => before.people } }),
            mayBefore
          );
          assert.deepEqual(rights, rightsBefore);
          // One is put into groups, which rc.4 cannot say.
          const ops = await services.groups.create({
            name: 'Ops',
            permissions: ['approve', 'queue'],
          });
          await services.people.update('observer', {
            groups: [
              { group: 'read', projects: null },
              { group: ops.id, projects: ['demo'] },
            ],
          });
          // And an owner is saved in the new form, with nothing changed.
          await services.people.update('second owner', {
            description: 'Saved',
          });
        });
        await t.test('keeps one merge queue entry per job', async () => {
          const queue = await services.kv.get('merge.queue', lane);
          assert.equal(queue.paused, true);
          assert.equal(queue.entries.length, 1);
          assert.equal(queue.entries[0].reviewedAt, 2);
          // A rule changes before the first pass can take the queue over.
          await services.projects.update('demo', {
            providerOverrides: {
              ...queueOn,
              mergeQueue: { enabled: true, approvalHours: 4 },
            },
          });
        });
        await t.test('finishes the job rc.4 left running', async () => {
          await rm(join(pauseDir, running.id));
          const finished = await waitForState(
            services,
            running.id,
            ['succeeded', 'failed', 'parked'],
            45000
          );
          assert.equal(finished.state, 'succeeded');
          assert.equal(finished.metadata.pushed, true);
        });
        await t.test('runs a job rc.4 queued', async () => {
          await services.settings.update('swarm', { maxConcurrentJobs: 1 });
          const finished = await waitForState(
            services,
            queued.id,
            ['succeeded', 'failed', 'parked'],
            45000
          );
          assert.equal(finished.state, 'succeeded');
          assert.equal(finished.metadata.pushed, true);
        });
        await t.test('takes over the merge queue of rc.4', async () => {
          await waitUntil(
            async () => {
              const row = await services.kv.get('merge.queue', lane);
              return !row;
            },
            { what: 'the first pass of the merge queue', timeoutMs: 30000 }
          );
          const project = await services.projects.get('demo');
          const { key } = await laneFor({ services }, project);
          const queue = await services.kv.get('merge.queue', key);
          assert.equal(queue.paused, true);
          assert.equal(queue.entries[0].id, done.id);
          assert.equal('automatic' in queue, false);
          assert.partialDeepStrictEqual(project.providerOverrides, {
            mergeQueue: { queueReviewedWork: true },
          });
          // rc.4 looks under the rules it had.
          await services.projects.update('demo', {
            providerOverrides: queueOn,
          });
        });
      } finally {
        await current.stop();
      }
      const upgraded = open();
      try {
        await t.test('applies every migration once', async () => {
          const applied = await appliedMigrations(upgraded);
          assert.deepEqual(applied, MIGRATIONS.map(({ id }) => id).toSorted());
        });
        await t.test('rolls back to rc.4 and forward again', async () => {
          const { migrate: migrateBefore } =
            await previous('store/migrate.mjs');
          const pending = await migrateBefore(upgraded);
          assert.deepEqual(pending, []);
          const { createServices: createBefore } =
            await previous('services/index.mjs');
          const { may: mayBefore } = await previous('services/permissions.mjs');
          const options = {
            store: upgraded,
            events: createEventBus(),
            log,
            clock: { now: () => Date.now() },
            secrets: createSecrets(randomBytes(32)),
            paths: createPaths(home.path),
            nodeId: 'upgrade',
          };
          const back = createBefore(options);
          // A queue that rc.4 still found could land work a second time.
          const { lanes } = await previous('git/merge.mjs');
          const queues = await lanes({ services: back, clock: options.clock });
          assert.deepEqual(
            queues.map((/** @type {any} */ q) => q.entries),
            [[]]
          );
          const rights = await rightsOf(back, mayBefore);
          assert.deepEqual(rights.observer, [
            'ask undefined',
            'ask null',
            'ask demo',
            'ask other',
          ]);
          assert.equal(rights['second owner']?.length, 16);
          await back.people.update('second owner', { roles: ['member'] });
          await back.people.update('observer', {
            description: 'Saved by rc.4',
          });

          const { people } = createServices(options);
          const demoted = await people.get('second owner');
          assert.deepEqual(
            demoted.groups.map(({ group }) => group),
            ['triage']
          );
          const kept = await people.get('observer');
          assert.equal(kept.description, 'Saved by rc.4');
          assert.deepEqual(
            kept.groups.map(({ name }) => name),
            ['Read', 'Ops']
          );
        });
        await t.test('moves only open review loops to converge', async () => {
          const rows = await upgraded.all(
            'SELECT id, review_data FROM jobs WHERE review_data IS NOT NULL'
          );
          const policies = new Map(
            rows.map(row => [row.id, json(row.review_data).policy])
          );
          assert.equal(policies.get(done.id), 'converge');
          assert.equal(policies.get(held.id), 'strict');
        });
      } finally {
        await upgraded.close();
      }
    }
  );
}
