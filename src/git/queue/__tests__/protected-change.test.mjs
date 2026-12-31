import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { git } from '#executor/git.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { unaskedChange } from '../grant-cover.mjs';
import { fileDecision } from '../landing-decision.mjs';
import { processProject } from '../processor.mjs';
import { noteReviewedChange } from '../protected-change.mjs';
import { readLane, saveLane } from '../state.mjs';
import { orchestrated } from './orchestrator-approval-lab.mjs';
import { entriesOf, filesAt, lab, settle, shown } from './queue-lab.mjs';
import { policy, repairs, script } from './repair-lab.mjs';

/** @import { Entry } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

/** Who queues the clean-up jobs of the daemon. */
const VESPIARY = 'vespiary';
const PERSON = 'person:bea';

/** @param {Lab} repo - Fixture
 * @param {Record<string,string|null>} files - New content, null to delete */
async function put({ root }, files) {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    if (text === null) {
      await rm(file);
      continue;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

const manifest = JSON.stringify(
  {
    name: 'demo',
    scripts: { test: 'node --test', gate: 'node scripts/gate.mjs' },
  },
  null,
  2
);

const webManifest = JSON.stringify(
  { name: 'web', scripts: { test: 'node ../tools/run.mjs' } },
  null,
  2
);

const oneTest = "test('adds', () => {});\n";
const twoTests = `${oneTest}test('takes', () => {});\n`;

/** What a clean-up can do to tests, none of it in a protected file. */
const takenTests = [
  { name: 'gone', path: 'test/gone.test.mjs', text: null },
  { name: 'fewer', path: 'test/sum.test.mjs', text: oneTest },
  {
    name: 'skipped',
    path: 'test/skip.test.mjs',
    text: oneTest.replace('test(', 'test.skip('),
  },
];

/** Files that the changes below edit, move and delete.
 * @param {Lab} repo - Fixture
 * @returns {Promise<string>} The commit all work starts from */
async function seed(repo) {
  await repo.work('switch', '-qC', 'seed', 'origin/main');
  await put(repo, {
    '.husky/pre-commit': 'npm test\n',
    'AGENTS.md': 'Be careful.\n',
    'tool/CLAUDE.md': 'Use tabs.\n',
    'package.json': manifest,
    'web/package.json': webManifest,
    'scripts/gate.mjs': 'process.exit(1);\n',
    'tools/run.mjs': 'process.exit(1);\n',
    'run.sh': 'one\ntwo\nthree\nfour\nfive\nsix\n',
    'checks.mjs': `${twoTests}// one\n// two\n// three\n// four\n// five\n// six\n`,
    'test/gone.test.mjs': oneTest,
    'test/sum.test.mjs': twoTests,
    'test/skip.test.mjs': oneTest,
    'test/old.test.mjs': oneTest,
  });
  const start = await repo.commit('seed', {});
  await repo.publish('HEAD');
  return start;
}

/** Reviewed work on its own branch, put in the queue.
 * @param {Lab} repo - Fixture
 * @param {{start:string,name:string,files:Record<string,string|null>,by?:string,metadata?:any}} change - What it does, who queued its job and how
 * @returns {Promise<string>} Its job */
async function offer(repo, { start, name, files, by = VESPIARY, metadata }) {
  await repo.work('switch', '-qC', name, start);
  await put(repo, files);
  await repo.commit(name, {});
  repo.hooks.queuedBy = by;
  const item = await repo.submit(start, undefined, metadata);
  await repo.review(item);
  return item.id;
}

/** How a repair of tests is queued. */
const testRepair = /** @type {any} */ ({
  testRepair: true,
  repairedTests: ['adds', 'takes'],
});

const repairNeeds =
  'Needs you: this work repairs flaky or slow tests, and a person approves each such landing. Vespiary did not check that these tests ran, so a removed or renamed one would look repaired: `adds`, `takes`.';

/** @param {Lab} repo - Fixture
 * @param {string} id - Waiting repair
 * @returns {Promise<any>} Its request, which names the tests */
async function namesTests(repo, id) {
  const entry = await shown(repo, id);
  const request = await repo.t.services.approvals.get(entry.decisionRef);
  assert.ok(JSON.stringify(request).includes(repairNeeds));
  return entry;
}

/** @param {string} path - Protected path
 * @returns {string} What a person reads */
const needs = path =>
  `Needs you: Vespiary started this work itself, and it changes \`${path}\`.`;

/** @param {Job} job - Worker
 * @returns {boolean} Whether it runs the checks */
const checking = job => job.mode === 'ro' && job.kind !== 'review';

const unread =
  'Needs you: Vespiary started this work itself and could not check which files it changes.';

/** @param {Lab} repo - Fixture
 * @param {string[]} landed - Jobs that must land
 * @param {string[]} waiting - Jobs that must wait for a person */
async function settled(repo, landed, waiting) {
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return (
      landed.every(id => entries.get(id)?.state === 'landed') &&
      waiting.every(id => {
        const entry = entries.get(id);
        return entry?.state === 'needs decision' && entry.decisionRef;
      })
    );
  });
}

/** The entry and its request both say why.
 * @param {Lab} repo - Fixture
 * @param {string} id - Waiting job
 * @param {string} path - Path they name */
async function asks(repo, id, path) {
  const entry = await shown(repo, id);
  assert.equal(entry.grantReason, needs(path));
  const request = await repo.t.services.approvals.get(entry.decisionRef);
  assert.ok(
    JSON.stringify(request).includes(JSON.stringify(needs(path)).slice(1, -1)),
    path
  );
}

/** @type {{name:string,path:string,files:Record<string,string|null>}[]} */
const changes = [
  {
    name: 'workflow',
    path: '.github/workflows/ci.yml',
    files: { '.github/workflows/ci.yml': 'on: push\n' },
  },
  {
    name: 'hook',
    path: '.husky/pre-commit',
    files: { '.husky/pre-commit': 'true\n' },
  },
  {
    name: 'subfolder',
    path: 'tool/CLAUDE.md',
    files: { 'tool/CLAUDE.md': 'Use spaces.\n' },
  },
  {
    name: 'moved',
    path: 'AGENTS.md',
    files: { 'AGENTS.md': null, 'notes.md': 'Be careful.\n' },
  },
  {
    name: 'deleted',
    path: '.husky/pre-commit',
    files: { '.husky/pre-commit': null },
  },
  {
    name: 'scripts',
    path: 'package.json',
    files: { 'package.json': manifest.replace('node --test', 'true') },
  },
  {
    name: 'dependency',
    path: 'web/package.json',
    files: {
      'web/package.json': webManifest.replace(
        '"name": "web",',
        '"name": "web",\n  "dependencies": { "left-pad": "1.3.0" },'
      ),
    },
  },
  {
    name: 'lockfile',
    path: 'package-lock.json',
    files: { 'package-lock.json': '{}\n' },
  },
  {
    name: 'script',
    path: 'scripts/gate.mjs',
    files: { 'scripts/gate.mjs': 'process.exit(0);\n' },
  },
  {
    name: 'shared',
    path: 'tools/run.mjs',
    files: { 'tools/run.mjs': 'process.exit(0);\n' },
  },
];

const ordinary = {
  'code.mjs': 'export const one = 1;\n',
  'web/package.json': webManifest.replace('"web"', '"site"'),
};

const settings = { checks: [['npm', 'test']], batchWaitSeconds: 0 };

for (const driver of DRIVERS) {
  describe(`protected paths under a grant (${driver})`, () => {
    it('asks a person for each protected change of a clean-up', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      const start = await seed(repo);
      /** @type {string[]} */
      const waiting = [];
      for (const { name, files } of changes) {
        const id = await offer(repo, { start, name, files });
        waiting.push(id);
      }
      const plain = await offer(repo, {
        start,
        name: 'ordinary',
        files: ordinary,
      });
      const asked = await offer(repo, {
        start,
        name: 'asked',
        files: { '.github/workflows/asked.yml': 'on: push\n' },
        by: PERSON,
      });

      await settled(repo, [plain, asked], waiting);

      for (const [index, { path }] of changes.entries()) {
        await asks(repo, waiting[index], path);
      }
      const files = await repo.run('diff', '--name-only', start, 'main');
      assert.deepEqual(files.split('\n'), [
        '.github/workflows/asked.yml',
        'code.mjs',
        'web/package.json',
      ]);
      const entries = await entriesOf(repo);
      assert.equal(entries.get(asked)?.selfStarted, false);
      assert.equal(entries.get(plain)?.selfStarted, true);
    });

    it('asks a person where a clean-up takes tests away', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, { ...settings, approvalMode: 'automatic' });
      const start = await seed(repo);
      /** @type {string[]} */
      const waiting = [];
      for (const { name, path, text } of takenTests) {
        const files = { [path]: text };
        const id = await offer(repo, { start, name, files });
        waiting.push(id);
      }
      const added = await offer(repo, {
        start,
        name: 'added',
        files: { 'test/new.test.mjs': oneTest },
      });
      const asked = await offer(repo, {
        start,
        name: 'asked',
        files: { 'test/old.test.mjs': null },
        by: PERSON,
      });

      await settled(repo, [added, asked], waiting);

      for (const [index, { path }] of takenTests.entries()) {
        await asks(repo, waiting[index], path);
      }
    });

    for (const approvalMode of /** @type {const} */ ([
      'standing',
      'automatic',
    ])) {
      it(`names the tests of a repair under ${approvalMode} approval`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await lab(t, { ...settings, approvalMode });
        const start = await seed(repo);
        repo.hooks.queuedBy = PERSON;
        const first = await repo.submit(start, undefined, testRepair);
        await repo.work('switch', '-qC', 'fix', start);
        await put(repo, { 'code.mjs': 'export const one = 1;\n' });
        await repo.commit('fix', {});
        // A job that continues the repair, which nothing else marks.
        const fix = await repo.submit(start, first.id);
        await repo.review(fix);

        await settled(repo, [], [fix.id]);

        const entry = await namesTests(repo, fix.id);
        assert.equal(entry.grantReason, repairNeeds);
      });
    }

    it('names the tests where the orchestrator may approve and asks', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const start = await seed(repo);
      const files = { 'code.mjs': 'export const one = 1;\n' };
      const change = { start, name: 'repair', files, metadata: testRepair };
      const id = await offer(repo, { ...change, by: PERSON });

      await settled(repo, [], [id]);

      const { candidate = '', decisionRef } = await namesTests(repo, id);
      // With that request gone, an agent asks in its own words.
      const { approvals } = t.services;
      const own = await approvals.get(String(decisionRef));
      await approvals.cancel(own.id, { by: 'person:operator' });
      const filed = await fileDecision(
        repo.ctx,
        {
          title: 'Land it',
          context: 'All good.',
          options: [
            {
              label: 'Land tested commit',
              consequence: 'Lands.',
              action: { type: 'land', workItem: id, sha: candidate },
            },
            { label: 'Keep parked', consequence: 'Waits.' },
          ],
          work_ref: id,
          expires_in: 3600,
          default: 'Keep parked',
        },
        { by: `job:${id}` }
      );
      const asked = await approvals.get(filed.ref);
      assert.notEqual(filed.ref, decisionRef);
      assert.ok(JSON.stringify(asked).includes(`${repairNeeds} All good.`));
    });

    it('asks about work built before the queue noted its changes', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      const start = await seed(repo);
      const id = await offer(repo, { start, ...changes[0] });
      for (let i = 0; i < 6; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(undefined, checking);
      }
      const old = await readLane(repo.ctx, repo.p);
      const lane = structuredClone(old);
      const [entry] = lane.entries;
      assert.equal(entry.state, 'checking');
      delete entry.selfStarted;
      delete entry.protectedChange;
      await saveLane(repo.ctx, old, lane);

      await repo.release();
      await settled(repo, [], [id]);

      const found = await shown(repo, id);
      assert.equal(found.grantReason, unread);
      const files = await filesAt(repo, 'main');
      assert.equal(files.includes(changes[0].path), false);
    });

    it('asks about later work on a job queued before the mark', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      const start = await seed(repo);
      repo.hooks.queuedBy = VESPIARY;
      const first = await repo.submit(start);
      await repo.work('switch', '-qC', 'fix', start);
      await put(repo, changes[0].files);
      await repo.commit('fix', {});
      repo.hooks.queuedBy = PERSON;
      const fix = await repo.submit(start, first.id);
      // The release before this one set no mark on what continued a clean-up.
      const { metadata } = await t.services.jobs.get(fix.id);
      delete metadata.selfStarted;
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify(metadata),
        fix.id,
      ]);
      await repo.review(fix);

      await settled(repo, [], [fix.id]);

      await asks(repo, fix.id, changes[0].path);
    });

    it('lands a clean-up in a repository without a package.json', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      await repo.work('switch', '-qC', 'seed', 'origin/main');
      const start = await repo.commit('seed', {});
      await repo.publish('HEAD');
      const id = await offer(repo, {
        start,
        name: 'ordinary',
        files: { 'code.mjs': 'export const one = 1;\n' },
      });

      await settled(repo, [id], []);
    });

    it('lets the rest of a batch land under an automatic grant', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, {
        ...settings,
        approvalMode: 'automatic',
        batchSize: 4,
      });
      const start = await seed(repo);
      const held = await offer(repo, { start, ...changes[0] });
      const plain = await offer(repo, {
        start,
        name: 'ordinary',
        files: ordinary,
      });

      await settled(repo, [plain], [held]);

      await asks(repo, held, changes[0].path);
    });

    it('asks where the change follows a file into a hook folder', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      const start = await seed(repo);
      const id = await offer(repo, {
        start,
        name: 'edit',
        files: { 'run.sh': 'changed\ntwo\nthree\nfour\nfive\nsix\n' },
      });
      await repo.work('switch', '-qC', 'target', start);
      await repo.work('mv', 'run.sh', '.husky/run.sh');
      await repo.commit('target', {});
      await repo.publish('HEAD');

      // The replay follows the move, so another model looks at the result.
      for (let i = 0; i < 12; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job =>
          job.title.startsWith('Lightweight review') ? 'APPROVED' : undefined
        );
      }

      const entries = await entriesOf(repo);
      assert.equal(entries.get(id)?.state, 'needs decision');
      await asks(repo, id, '.husky/run.sh');
    });

    it('asks where a test goes from a file the target made one', async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, settings);
      const start = await seed(repo);
      const text = await repo.run('show', `${start}:checks.mjs`);
      const id = await offer(repo, {
        start,
        name: 'fewer',
        files: { 'checks.mjs': `${text.replace(twoTests, oneTest)}\n` },
      });
      await repo.work('switch', '-qC', 'target', start);
      await repo.work('mv', 'checks.mjs', 'test/checks.mjs');
      await repo.commit('target', {});
      await repo.publish('HEAD');

      for (let i = 0; i < 12; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job =>
          job.title.startsWith('Lightweight review') ? 'APPROVED' : undefined
        );
      }

      const entries = await entriesOf(repo);
      assert.equal(entries.get(id)?.state, 'needs decision');
      await asks(repo, id, 'test/checks.mjs');
    });

    for (const [title, extra, path] of /** @type {const} */ ([
      ['lands a repair of ordinary code', {}, undefined],
      [
        'asks about a repair that changes a workflow',
        { '.github/workflows/ci.yml': 'on: push\n' },
        '.github/workflows/ci.yml',
      ],
    ])) {
      it(`keeps the mark on a check repair and ${title}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await lab(t, { ...policy, batchWaitSeconds: 0 });
        script(repo);
        const repaired = repo.hooks.repair;
        repo.hooks.repair = async job => {
          await repaired?.(job);
          await put(repo, extra);
        };
        const start = await seed(repo);
        await offer(repo, { start, name: 'bad', files: { bad: 'bad\n' } });

        await settle(repo, async () => {
          const [repair] = await repairs(repo);
          const entries = await entriesOf(repo);
          const state = entries.get(repair?.id)?.state;
          return state === (path ? 'needs decision' : 'landed');
        });

        const [repair] = await repairs(repo);
        assert.equal(repair.metadata.selfStarted, true);
        const entries = await entriesOf(repo);
        assert.equal(entries.get(repair.id)?.selfStarted, true);
        if (path) {
          await asks(repo, repair.id, path);
        }
        const files = await filesAt(repo, 'main');
        assert.equal(files.includes('bad'), !path);
      });
    }
  });
}

describe('a note of the change', () => {
  const entry = /** @type {Entry} */ (
    /** @type {unknown} */ ({
      selfStarted: true,
      candidate: 'c',
      head: 'h',
      reviewedBase: 'b',
    })
  );
  it('counts as protected if it is missing, unreadable or stale', () => {
    for (const note of [
      undefined,
      { head: 'h', base: 'b', path: null },
      { head: 'old', base: 'b', path: '' },
      { head: 'h', base: 'old', path: '' },
    ]) {
      const found = unaskedChange({ ...entry, protectedChange: note });
      assert.equal(found, unread, JSON.stringify(note));
    }
  });

  it('is not asked for without a mark or a candidate', () => {
    assert.equal(unaskedChange({ ...entry, selfStarted: false }), undefined);
    assert.equal(unaskedChange({ ...entry, candidate: undefined }), undefined);
    const clean = { head: 'h', base: 'b', path: '' };
    assert.equal(
      unaskedChange({ ...entry, protectedChange: clean }),
      undefined
    );
  });

  it('records a diff that cannot be read as protected', async () => {
    await using repo = await tempDirectory('vsp-unread-');
    const options = { cwd: repo.path, env: { PATH: process.env.PATH ?? '' } };
    await git(['init', '--bare', '--quiet'], options);
    const lane =
      /** @type {Parameters<typeof noteReviewedChange>[1]['lane']} */ (
        /** @type {unknown} */ ({ entries: [] })
      );
    const work = /** @type {Entry} */ ({
      ...entry,
      head: '1'.repeat(40),
      reviewedBase: '2'.repeat(40),
    });

    await noteReviewedChange(options, {
      lane,
      entry: work,
      source: /** @type {Job} */ (
        /** @type {unknown} */ ({ createdBy: VESPIARY, metadata: {} })
      ),
      p: /** @type {any} */ ({ setupCommand: null }),
      policy: { checks: [], regenerate: [] },
    });

    assert.equal(work.protectedChange?.path, null);
    assert.equal(unaskedChange(work), unread);
  });

  it('counts a submodule that moved, under any name', async () => {
    await using repo = await tempDirectory('vsp-gitlink-');
    const options = { cwd: repo.path, env: { PATH: process.env.PATH ?? '' } };
    await git(['init', '--quiet'], options);
    // Trees are all a comparison needs.
    const tree = async (/** @type {string} */ at) => {
      await git(
        ['update-index', '--add', '--cacheinfo', `160000,${at},vendored`],
        options
      );
      const written = await git(['write-tree'], options);
      return written.trim();
    };
    const reviewedBase = await tree('1'.repeat(40));
    const head = await tree('2'.repeat(40));
    // As a project may set it, to keep submodules out of a diff.
    await git(['config', 'diff.ignoreSubmodules', 'all'], options);
    const work = /** @type {Entry} */ ({ ...entry, head, reviewedBase });
    const lane = /** @type {any} */ ({ entries: [] });

    await noteReviewedChange(options, {
      lane,
      entry: work,
      source: /** @type {Job} */ (
        /** @type {unknown} */ ({ createdBy: VESPIARY, metadata: {} })
      ),
      p: /** @type {any} */ ({ setupCommand: null }),
      policy: { checks: [], regenerate: [] },
    });

    assert.equal(work.protectedChange?.path, 'vendored');
  });

  it('names a protected file before a weakened test ahead of it', async () => {
    await using repo = await tempDirectory('vsp-order-');
    const options = { cwd: repo.path, env: { PATH: process.env.PATH ?? '' } };
    await git(['init', '--quiet'], options);
    /** @param {string} test - Text of a test file
     * @param {string} gate - What the checks of `package.json` run
     * @returns {Promise<string>} A tree with both */
    const tree = async (test, gate) => {
      await writeFile(join(repo.path, '0.test.mjs'), test);
      const scripts = { scripts: { test: gate } };
      await writeFile(join(repo.path, 'package.json'), JSON.stringify(scripts));
      await git(['add', '--all'], options);
      const written = await git(['write-tree'], options);
      return written.trim();
    };
    const reviewedBase = await tree("test('a', run);\n", 'node --test');
    const head = await tree('\n', 'true');
    const lane = /** @type {any} */ ({ entries: [] });
    const source = /** @type {Job} */ (
      /** @type {unknown} */ ({ createdBy: VESPIARY, metadata: {} })
    );
    const p = /** @type {any} */ ({ setupCommand: null });
    const rules = { checks: [], regenerate: [] };
    const work = /** @type {Entry} */ ({ ...entry, head, reviewedBase });

    const noted = { lane, entry: work, source, p, policy: rules };

    await noteReviewedChange(options, noted);

    assert.equal(work.protectedChange?.path, 'package.json');
  });

  it('keeps a path from ending its quotes', () => {
    const note = { head: 'h', base: 'b', path: 'a`\n[x](y)' };
    assert.equal(
      unaskedChange({ ...entry, protectedChange: note }),
      needs("a' [x](y)")
    );
  });
});
