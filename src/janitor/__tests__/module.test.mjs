import assert from 'node:assert/strict';
import { readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { useTestJail } from '#test/git-jail.mjs';
import { useFixtureUmask } from '#test/host.mjs';

import { recordPass } from '../report.mjs';
import { createJanitorModule } from '../schedule.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { JanitorReport } from '../types.d.ts' */

describe('janitor module', () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;
  let usedPct = 50;

  before(async () => {
    const module = createJanitorModule({
      intervalMs: 0,
      deps: {
        busyPaths: async () => new Set(),
        diskUsage: async () => ({ usedPct, freeBytes: 1e9 }),
      },
    });
    daemon = await startTestDaemon({ modules: [module] });
  });

  after(async () => {
    await daemon.stop();
  });

  it('has no report before the first pass', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/report');
    const body = await response.json();
    assert.deepEqual(body, { report: null });
  });

  it('runs a dry pass on request without auditing it, and serves it as the last report', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: {},
    });
    assert.equal(response.status, 200);
    /** @type {any} */
    const { report } = await response.json();
    assert.equal(report.apply, false);
    assert.equal(report.level, 'normal');
    const last = await daemon.adminFetch('/api/v1/janitor/report');
    /** @type {any} */
    const body = await last.json();
    assert.equal(body.report.at, report.at);
    const audits = await daemon.services.audit.list({ action: 'janitor.run' });
    assert.equal(audits.length, 0);
  });

  it('audits an applied pass and raises a disk alert under pressure, once per cooldown', async () => {
    usedPct = 92;
    const first = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { apply: true },
    });
    /** @type {any} */
    const { report } = await first.json();
    assert.equal(report.level, 'critical');
    await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { apply: true },
    });
    const alerts = await daemon.services.eventsLog.list({ types: ['alert'] });
    assert.equal(alerts.filter(event => event.data.kind === 'disk').length, 1);
    assert.equal(alerts[0]?.data.level, 'error');
    const audits = await daemon.services.audit.list({ action: 'janitor.run' });
    assert.equal(audits.length, 2);
  });

  it('validates the request body', async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { force: true },
    });
    assert.equal(response.status, 400);
  });

  it('is admin-only for runs', async () => {
    const { token } = await daemon.services.tokens.create({
      label: 'obs',
      role: 'observer',
    });
    const read = await daemon.httpFetch('/api/v1/janitor/report', { token });
    assert.equal(read.status, 200);
    const run = await daemon.httpFetch('/api/v1/janitor/run', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(run.status, 403);
  });
});

/**
 * Records a pass's report and hands back what was recorded.
 *
 * @param {Record<string, any>} report
 * @returns {Promise<unknown[][]>}
 */
const recorded = async report => {
  /** @type {unknown[][]} */
  const calls = [];
  const ctx = /** @type {any} */ ({
    nodeId: 'n1',
    services: {
      logs: {
        /** @param {unknown[]} args */
        record: async (...args) => {
          calls.push(args);
        },
      },
    },
  });

  await recordPass(
    ctx,
    /** @type {any} */ ({
      apply: true,
      pruned: null,
      actions: [],
      reclaimableBytes: 0,
      ...report,
    })
  );

  return calls;
};

describe('janitor passes in the log', () => {
  it('records an applied pass that deleted rows or files', async () => {
    const rows = await recorded({
      pruned: { events: 3, samples: 0, audit: null },
      actions: [{ what: 'events', done: true }],
    });
    assert.deepEqual(rows, [
      [
        'janitor.pass',
        {
          subject: { kind: 'node', id: 'n1' },
          data: {
            pruned: { events: 3, samples: 0, audit: null },
            actions: 0,
            freedBytes: 0,
          },
        },
      ],
    ]);

    const files = await recorded({
      actions: [{ what: 'worktree', done: true }],
      reclaimableBytes: 2048,
    });
    assert.equal(files.length, 1);
  });

  it('warns instead of failing the pass when the entry cannot be written', async () => {
    /** @type {unknown[]} */
    const warnings = [];
    const ctx = /** @type {any} */ ({
      nodeId: 'n1',
      log: {
        /**
         * @param {unknown[]} args
         * @returns {number}
         */
        warn: (...args) => warnings.push(args),
      },
      services: {
        logs: {
          record: async () => {
            throw new Error('store down');
          },
        },
      },
    });

    await recordPass(
      ctx,
      /** @type {any} */ ({
        apply: true,
        pruned: { events: 1 },
        actions: [],
        reclaimableBytes: 0,
      })
    );

    assert.equal(warnings.length, 1);
  });

  it('records nothing for a dry run or a pass that deleted nothing', async () => {
    const dry = await recorded({
      apply: false,
      actions: [{ what: 'worktree', done: false }],
    });
    const idle = await recorded({
      pruned: { events: 0, samples: 0, audit: 0 },
      actions: [{ what: 'events', done: true }],
    });

    assert.deepEqual([...dry, ...idle], []);
  });
});

/**
 * A project folder with a sparse checkout and the idle worktrees of two
 * finished jobs. Git runs a command of the second one if it reads the settings
 * in its git folder.
 * @param {TestContext} t
 * @param {Record<string, string>} env
 * @returns {Promise<{ source: string;
 * clean: string;
 * own: string;
 * marker: string;
 * notes: () => Promise<string[]>;
 * }>}
 */
const sparseFolder = async (t, env) => {
  const source = await createSourceRepo();
  const daemon = await startTestDaemon({
    env,
    modules: [
      createJanitorModule({
        intervalMs: 0,
        deps: {
          busyPaths: async () => new Set(),
          diskUsage: async () => ({ usedPct: 50, freeBytes: 1e9 }),
        },
      }),
    ],
  });
  t.after(async () => {
    await daemon.stop();
    await rm(source, { recursive: true, force: true });
  });
  await daemon.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const { paths } = daemon.daemon.ctx;
  if (env.VESPIARY_AGENT_USER) {
    await useTestJail(paths);
    t.after(() => dropJail(paths));
  }
  const [clean, own] = ['j_clean', 'j_own'].map(id => {
    const dir = paths.worktree('demo', id);
    git(source, ['worktree', 'add', '--quiet', '-b', `vespiary/${id}`, dir]);

    return dir;
  });
  const marker = join(paths.home, 'marker');
  await writeFile(join(own, '.gitattributes'), '* filter=own\n');
  await writeFile(
    join(source, '.git', 'worktrees', 'j_own', 'config.worktree'),
    `[filter "own"]\n\tclean = "touch '${marker}'; cat"\n`
  );
  const idle = new Date(Date.now() - 2 * 86_400_000);
  for (const dir of [clean, own]) {
    const names = await readdir(dir);
    for (const path of [...names.map(name => join(dir, name)), dir]) {
      await utimes(path, idle, idle);
    }
  }
  git(source, ['sparse-checkout', 'set', '--cone', '.']);

  /**
   * Runs a real pass and returns why each worktree went or stayed.
   *
   * @returns {Promise<string[]>}
   */
  const notes = async () => {
    const response = await daemon.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { apply: true, full: true },
    });
    /** @type {{ report: JanitorReport }} */
    const { report } = await response.json();

    return [clean, own].map(
      dir => report.actions.find(({ path }) => path === dir)?.note ?? ''
    );
  };

  return { source, clean, own, marker, notes };
};

describe('janitor on a project folder with a sparse checkout', () => {
  useFixtureUmask();

  it('keeps its worktrees and says why while an agent user could set what git runs there', async t => {
    const { source, clean, own, marker, notes } = await sparseFolder(t, {
      VESPIARY_AGENT_USER: 'vespiary-agent',
    });
    const refused = await notes();
    const ran = await pathExists(marker);
    assert.equal(ran, false, 'git took no command from the worktree');
    for (const note of refused) {
      assert.match(note, /^kept: .*config has extensions\.worktreeConfig on/);
      assert.match(
        note,
        /Turn it off.*"Your own commands where jobs write" in https:\/\/\S+\/docs\/security\.md/
      );
      assert.doesNotMatch(note, /git config --unset/);
    }
    for (const dir of [clean, own]) {
      const kept = await pathExists(dir);
      assert.ok(kept);
    }

    git(source, ['config', '--unset', 'extensions.worktreeConfig']);
    const [removed, dirty] = await notes();
    assert.match(removed, /clean, branch kept/);
    assert.equal(dirty, 'kept: uncommitted changes');
    const left = await pathExists(clean);
    assert.equal(left, false);
    const ranLater = await pathExists(marker);
    assert.equal(ranLater, false);
  });

  it("cleans up as ever where jobs run as the daemon's user", async t => {
    const { clean, notes } = await sparseFolder(t, {});
    const [removed] = await notes();
    assert.match(removed, /clean, branch kept/);
    const left = await pathExists(clean);
    assert.equal(left, false);
  });
});
