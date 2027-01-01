import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { orchestratorVerdict } from '../orchestrator-approval.mjs';
import { policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { main } from './landing-rights-lab.mjs';
import {
  allow,
  asked,
  BEA,
  entryOf,
  kept,
  lands,
  offer,
  orchestrated,
  person,
  requests,
  seed,
} from './orchestrator-approval-lab.mjs';
import { lab, submitAll } from './queue-lab.mjs';

/** @import { Entry } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/** @param {TestServices} t - Services
 * @param {Record<string,string|null>} files - What the work changes
 * @param {Record<string,string>} [before] - What the target holds
 * @returns {Promise<string>} What the person who is asked reads */
const refused = async (t, files, before) => {
  const repo = await orchestrated(t);
  if (before) {
    await seed(repo, before);
  }
  const { id } = await offer(repo, { files });
  const tip = await main(repo);
  const context = await asked(repo, id);
  await kept(repo, id, tip);
  return context;
};

/** @param {TestServices} t - Services
 * @param {string} id - Job
 * @param {Record<string,string>} note - What its record says on top */
const noted = async (t, id, note) => {
  const { metadata } = await t.services.jobs.get(id);
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ ...metadata, ...note }),
    id,
  ]);
};

for (const driver of DRIVERS) {
  describe(`The orchestrator approves (${driver})`, () => {
    for (const batchSize of [1, 4]) {
      it(`lands reviewed work with no person and no request (batches of ${batchSize})`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await orchestrated(t, { batchSize });
        const ids = await submitAll(repo, ['a', 'b', 'c']);
        // What the only owner asked for needs nobody either.
        const own = await offer(repo, { by: 'person:operator' });

        await lands(repo, ...Object.values(ids), own.id);

        const filed = await requests(repo);
        assert.equal(filed, 0);
        const entry = await entryOf(repo, own.id);
        assert.equal(entry.actor, 'orchestrator');
        assert.equal(entry.approved, undefined);
        const [record] = await t.services.audit.list({
          action: 'merge.landed',
          search: own.id,
        });
        assert.equal(record.target, own.id);
        assert.equal(record.actor, 'orchestrator');
        const data = /** @type {Record<string,unknown>} */ (record.data);
        assert.equal(data.approver, 'orchestrator');
        assert.equal(data.review, entry.review);
        assert.equal(data.new, entry.candidate);
      });
    }

    it('leaves work to a person with the switch off, and to a standing approval as before', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await allow(repo, false);
      const { id } = await offer(repo);
      const context = await asked(repo, id);
      assert.doesNotMatch(context, /Needs you|orchestrator/);

      await using other = await createTestServices({ driver });
      const granted = await lab(other, { batchWaitSeconds: 0 });
      await allow(granted);
      const work = await offer(granted);
      await lands(granted, work.id);
      const { actor } = await entryOf(granted, work.id);
      assert.equal(actor, 'person:operator');
    });

    it('says which protected file a change touches', async () => {
      await using t = await createTestServices({ driver });
      const context = await refused(t, {
        '.github/workflows/ci.yml': 'on: push\n',
      });
      assert.match(
        context,
        /^Needs you: it changes `\.github\/workflows\/ci\.yml`\./
      );
    });

    for (const [title, before, files, path] of /** @type {const} */ ([
      [
        'deletes one in a subfolder',
        { 'sub/.github/workflows/old.yml': 'on: push\n' },
        { 'sub/.github/workflows/old.yml': null },
        'sub/.github/workflows/old.yml',
      ],
      [
        'moves one away',
        { 'AGENTS.md': 'Be careful.\n' },
        { 'AGENTS.md': null, 'notes.md': 'Be careful.\n' },
        'AGENTS.md',
      ],
      [
        'changes a file that a workflow names',
        {
          '.github/workflows/ci.yml':
            'steps:\n  - run: bash "${{ github.workspace }}/ops/ship.sh"\n',
          'ops/ship.sh': 'one\n',
        },
        { 'ops/ship.sh': 'two\n' },
        'ops/ship.sh',
      ],
      [
        'changes a lint plugin that the settings load',
        {
          '.oxlintrc.json': '{"jsPlugins":["./tools/plugin.mjs"]}\n',
          'tools/plugin.mjs': 'one\n',
        },
        { 'tools/plugin.mjs': 'two\n' },
        'tools/plugin.mjs',
      ],
      [
        'changes a script that a workflow picks with a wildcard',
        {
          '.github/workflows/ci.yml':
            'run: for f in ci/*.sh; do sh "$f"; done\n',
          'ci/test.sh': 'npm test\n',
        },
        { 'ci/test.sh': 'true\n' },
        'ci/test.sh',
      ],
      [
        'changes a script that only a Makefile names',
        { Makefile: 'check:\n\ttools/check\n', 'tools/check': 'one\n' },
        { 'tools/check': 'two\n' },
        'tools/check',
      ],
      [
        'changes what the settings of a package load',
        {
          'package.json': '{"jest":{"setupFiles":["./tools/setup.js"]}}\n',
          'tools/setup.js': 'one\n',
        },
        { 'tools/setup.js': 'two\n' },
        'tools/setup.js',
      ],
      [
        'changes settings of the tests',
        undefined,
        { 'vitest.config.mjs': 'export default {};\n' },
        'vitest.config.mjs',
      ],
    ])) {
      it(`leaves a change that ${title} to a person`, async () => {
        await using t = await createTestServices({ driver });
        const context = await refused(t, files, before);
        assert.ok(context.includes(`it changes \`${path}\``), context);
      });
    }

    it('lands a changelog that a workflow only reads', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await seed(repo, {
        '.github/workflows/release.yml': 'with:\n  body_path: CHANGELOG.md\n',
      });
      const { id } = await offer(repo, {
        files: { 'CHANGELOG.md': 'New.\n' },
      });
      await lands(repo, id);
    });

    it('asks where only the candidate puts the change in a protected place', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await seed(repo, { 'run.sh': 'one\ntwo\nthree\nfour\nfive\nsix\n' });
      await allow(repo, false);
      const { id } = await offer(repo, {
        files: { 'run.sh': 'changed\ntwo\nthree\nfour\nfive\nsix\n' },
      });
      await repo.work('fetch', '-q', 'origin');
      await repo.work('switch', '-qfC', 'moved', 'origin/main');
      await repo.work('mv', 'run.sh', 'run.config.js');
      await repo.commit('moved', {});
      await repo.publish('HEAD');
      await allow(repo);

      for (let i = 0; i < 12; i++) {
        await processProject(repo.ctx, repo.p);
        await repo.serve(async job =>
          job.title.startsWith('Lightweight review') ? 'APPROVED' : undefined
        );
      }

      const context = await asked(repo, id);
      assert.ok(context.includes('it changes `run.config.js`'), context);
    });

    it('asks where somebody who may not land asked for the work', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      await person(repo, 'bea', ['member']);
      const own = await offer(repo, { by: BEA });
      const direct = await asked(repo, own.id);
      assert.match(
        direct,
        /^Needs you: Bea asked for it and may not approve landings here\./
      );
      // Work that her job's agent queued, and work that follows up on it.
      const spawned = await offer(repo, { by: `job:${own.id}` });
      const inherited = await asked(repo, spawned.id);
      assert.match(inherited, /Bea asked for it/);
      const policy = await policyFor(repo.ctx, repo.p);
      for (const type of ['followUpOf', 'parent']) {
        const later = await offer(repo);
        await t.store.run(
          "INSERT INTO job_relations VALUES (?, ?, ?, 'x', 'test', 1)",
          [later.id, own.id, type]
        );
        const lane = await readLane(repo.ctx, repo.p);
        const entry = lane.entries.find(e => e.id === later.id);
        const verdict = await orchestratorVerdict(
          repo.ctx,
          lane,
          /** @type {Entry} */ (entry),
          policy
        );
        assert.match(String(verdict.why), /Bea asked for it/, type);
      }
    });

    for (const [title, by, note] of /** @type {const} */ ([
      ['a passkey nobody can place asked for it', 'passkey:Ghost', {}],
      [
        'a token that is gone queued it',
        undefined,
        { tokenId: `t_${'0'.repeat(22)}` },
      ],
      [
        'the job it fixes was removed',
        undefined,
        { fixOf: `j_${'0'.repeat(22)}` },
      ],
    ])) {
      it(`asks where ${title}`, async () => {
        await using t = await createTestServices({ driver });
        const repo = await orchestrated(t);
        const { id } = await offer(repo, { by });
        await noted(t, id, note);
        const context = await asked(repo, id);
        assert.match(context, /^Needs you: nobody can tell who asked for it\./);
      });
    }

    it('takes a token that names no person only from the orchestrator', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      for (const [role, trusted] of /** @type {const} */ ([
        ['operator', false],
        ['orchestrator', true],
      ])) {
        const token = await t.services.tokens.create({ label: role, role });
        const { id } = await offer(repo);
        await noted(t, id, { tokenId: token.id });
        if (trusted) {
          await lands(repo, id);
          continue;
        }
        const context = await asked(repo, id);
        assert.match(context, /^Needs you: nobody can tell who asked for it\./);
        await allow(repo, false);
        await control(
          repo.ctx,
          { action: 'remove', id },
          'person:operator',
          true
        );
        await allow(repo);
      }
    });

    it('asks where the entry or its history says so', async () => {
      await using t = await createTestServices({ driver });
      const repo = await orchestrated(t);
      const { id, head } = await offer(repo);
      await allow(repo, false);
      await asked(repo, id);
      await allow(repo);
      const lane = await readLane(repo.ctx, repo.p);
      const entry = /** @type {Entry} */ (lane.entries.find(e => e.id === id));
      const policy = await policyFor(repo.ctx, repo.p);
      /** @param {Partial<Entry>} change - What differs
       * @returns {Promise<{may:boolean,why?:string}>} The verdict */
      const verdict = change =>
        orchestratorVerdict(repo.ctx, lane, { ...entry, ...change }, policy);

      const whole = await verdict({});
      assert.deepEqual(whole, { may: true });
      // Without a candidate there is nothing to have read.
      const unbuilt = await verdict({
        candidate: undefined,
        protectedChange: undefined,
      });
      assert.deepEqual(unbuilt, { may: true });
      const note = /** @type {NonNullable<Entry['protectedChange']>} */ (
        entry.protectedChange
      );
      for (const protectedChange of [
        undefined,
        { ...note, path: null },
        { ...note, head: 'older' },
        { ...note, candidate: 'another' },
      ]) {
        const { why } = await verdict({ protectedChange });
        assert.equal(
          why,
          'Needs you: the files it changes could not be checked.'
        );
      }
      const repair = await verdict({ ciRepairWork: true });
      assert.deepEqual(repair, { may: true });
      const unread = await verdict({
        ciRepairWork: true,
        protectedChange: undefined,
      });
      assert.equal(unread.may, false);

      await repo.review({ id, head }, 'CHANGES REQUESTED');
      const later = await verdict({});
      assert.equal(later.may, false);
    });
  });
}
