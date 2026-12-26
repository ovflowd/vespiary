import assert from 'node:assert/strict';
import { it } from 'node:test';

import { decisionAnswers } from '#services/decision-wake.mjs';
import { reviewGrants } from '#services/decisions.mjs';
import { migrate } from '#store/migrate.mjs';
import { MIGRATIONS } from '#store/migrations/index.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { createTestStore, DRIVERS } from '#test/stores.mjs';

/**
 * @import {
 * Approval,
 * ApprovalsService,
 * Job,
 * Project,
 * Services,
 * } from '#services/types.d.ts'
 */
/** @import { Migration, Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

const requestIds = [
  ['032_typed_requests', '033_typed_requests'],
  ['033_request_principal', '034_request_principal'],
  ['034_request_waiting', '035_request_waiting'],
];
const decisionIds = [
  ['035_decisions', '049_decisions'],
  ['036_typed_decisions', '050_typed_decisions'],
];

/**
 * Builds the two request schemas using the IDs recorded by each source branch.
 * @param {'main'|'parent'|'reviewed'} source - Historical schema
 * @returns {Migration[]} Migrations on that branch
 */
const history = source => {
  const prior = MIGRATIONS.filter(m => m.id <= '031_chat_projects');
  const ids =
    source === 'main'
      ? requestIds
      : [...requestIds, ...decisionIds.slice(0, source === 'parent' ? 1 : 2)];
  const migrated = ids.map(([branchId, mainId]) => {
    const migration = MIGRATIONS.find(
      m => m.id === mainId || m.id === branchId
    );
    assert.ok(migration);
    return { ...migration, id: source === 'main' ? mainId : branchId };
  });
  const mainOnly = MIGRATIONS.filter(m =>
    [
      '032_actor_people',
      '036_legacy_request_approvals',
      '037_review_report_privacy',
    ].includes(m.id)
  );
  return [...prior, ...migrated, ...(source === 'main' ? mainOnly : [])];
};

for (const driver of DRIVERS) {
  for (const source of /** @type {const} */ (['main', 'parent', 'reviewed'])) {
    it(`upgrades the request and decision schema from ${source} (${driver})`, async () => {
      await using t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, { migrations: history(source) });
      await t.store.run(
        `INSERT INTO requests (id,title,text,kind,source,from_label,status,waiting_on,created_at,updated_at)
         VALUES ('r_old','Question','Keep this request','question','web','Owner','open','human',1,1)`
      );
      await migrate(t.store);
      const repeated = await migrate(t.store);
      assert.deepEqual(repeated, []);
      const request = await t.store.get(
        "SELECT waiting_on, text FROM requests WHERE id = 'r_old'"
      );
      assert.equal(request?.text, 'Keep this request');
      assert.equal(request?.waiting_on, 'human');
      await t.store.get(
        'SELECT decision_key, decider_person_id FROM approvals'
      );
    });
  }

  for (const source of ['parent', 'reviewed', 'previous recovery']) {
    it(`wakes with unkeyed results after retention and upgrade from ${source} (${driver})`, async () => {
      await using t = await createTestStore(driver, { migrate: false });
      const migrations = history('parent');
      await migrate(t.store, { migrations });
      const created = 1000;
      await t.store.run(
        "UPDATE schema_migrations SET applied_at = ? WHERE id = '035_decisions'",
        [created - 1]
      );
      const detail = JSON.stringify({
        context: 'Release the candidate?',
        detected: false,
        options: [
          { label: 'Release', consequence: 'Return the answer.' },
          { label: 'Defer', consequence: 'Keep waiting.' },
        ],
        choice: 'Release',
        note: 'Ship on Tuesday.',
      });
      const {
        choice: approvedChoice,
        note: approvedNote,
        ...unanswered
      } = JSON.parse(detail);
      // The old daemon left these approval rows after audit and event retention.
      const terminal = [
        ['K7QF', 'approved', detail, 'Owner', 'web', created, created, null],
        [
          'EXP',
          'expired',
          JSON.stringify({ ...unanswered, default: 'Defer', choice: 'Defer' }),
          null,
          null,
          created,
          created + 1000,
          null,
        ],
        [
          'NONE',
          'expired',
          JSON.stringify(unanswered),
          null,
          null,
          created,
          created + 1000,
          null,
        ],
        [
          'STOP',
          'cancelled',
          JSON.stringify(unanswered),
          'Owner',
          null,
          created,
          created + 1,
          null,
        ],
        [
          'WOKEN',
          'cancelled',
          JSON.stringify(unanswered),
          'Owner',
          null,
          created,
          created + 1,
          created + 2,
        ],
        ['OLD', 'approved', detail, 'Owner', 'web', 1, created, null],
        ['PLAIN', 'cancelled', '{}', 'Owner', null, created, created + 1, null],
      ];
      for (const [
        ref,
        state,
        saved,
        by,
        via,
        filed,
        decided,
        woken,
      ] of terminal) {
        await t.store.run(
          `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, state,
             created_at, expires_at, decided_by, decided_via, decided_at, decision_woken_at)
           VALUES (?, ?, 'decision', 'Release?', ?, 'token:orchestrator', ?, ?, ?, ?, ?, ?, ?)`,
          [
            ref,
            ref,
            saved,
            state,
            filed,
            created + 1000,
            by,
            via,
            decided,
            woken,
          ]
        );
      }
      if (source !== 'parent') {
        await migrate(t.store, { migrations: history('reviewed') });
        const cutover = await t.store.get(
          "SELECT applied_at FROM schema_migrations WHERE id = '036_typed_decisions'"
        );
        const afterCutover = Number(cutover?.applied_at) + 1;
        await t.store.run(
          `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, state,
             created_at, expires_at, decided_by, decided_via, decided_at)
           VALUES ('new-generic', 'AFTER', 'decision', 'Generic approval after cutover', ?,
             'token:orchestrator', 'approved', ?, ?, 'Owner', 'web', ?)`,
          [detail, afterCutover, afterCutover + 1000, afterCutover]
        );
      }
      if (source === 'previous recovery') {
        await t.store.run(
          "INSERT INTO schema_migrations (id, applied_at) VALUES ('051_legacy_decision_answers', ?)",
          [Date.now()]
        );
        await t.store.run(
          "UPDATE approvals SET kind = 'orchestrator.decision' WHERE ref IN ('OLD', 'K7QF')"
        );
      }
      await migrate(t.store);
      const answers = await decisionAnswers(
        { store: t.store },
        'token:orchestrator'
      );
      assert.deepEqual(
        answers.map(({ ref, state, choice, note }) => ({
          ref,
          state,
          choice,
          note,
        })),
        [
          {
            ref: 'K7QF',
            state: 'approved',
            choice: approvedChoice,
            note: approvedNote,
          },
          {
            ref: 'STOP',
            state: 'cancelled',
            choice: undefined,
            note: undefined,
          },
          { ref: 'EXP', state: 'expired', choice: 'Defer', note: undefined },
          { ref: 'NONE', state: 'expired', choice: undefined, note: undefined },
        ]
      );
    });
  }

  it(`links already queued standalone reruns to their review grant on upgrade (${driver})`, async () => {
    await using t = await createTestStore(driver, { migrate: false });
    await migrate(t.store, { migrations: history('reviewed') });
    await t.store.run(
      `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode,
          rank, state, max_attempts, created_by, created_at, updated_at, metadata)
       VALUES ('j_old', 'p_review', 'Review', 'Review it', 'review', 'codex',
          'ro', 0, 'cancelled', 1, 'Owner', 1, 1, '{}'),
         ('j_rerun', 'p_review', 'Review', 'Review it', 'review', 'codex',
          'ro', 1, 'queued', 1, 'Owner', 2, 2, '{"rerunOf":"j_old"}')`
    );
    await t.store.run(
      "INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES ('j_old', 1, 3)"
    );
    await migrate(t.store);
    const grant = await reviewGrants({ store: t.store }, 'j_rerun');
    assert.deepEqual(grant, { root: 'j_old', extra: 1, cancelled: true });
  });

  for (const deleted of [false, true]) {
    it(`binds pending review choices on upgrade with root deleted: ${deleted} (${driver})`, async () => {
      await using t = await createTestStore(driver, { migrate: false });
      await migrate(t.store, {
        migrations: MIGRATIONS.filter(m => m.id <= '053_review_series'),
      });
      await t.store.run(
        `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode,
           rank, state, max_attempts, created_by, created_at, updated_at, review_series_id)
         VALUES ('j_old', 'p_review', 'Review', 'Review it', 'review', 'codex',
            'ro', 0, 'cancelled', 1, 'Owner', 1, 1, NULL),
           ('j_first', 'p_review', 'Review', 'Review it', 'review', 'codex',
            'ro', 1, 'queued', 1, 'Owner', 2, 2, 'j_old'),
           ('j_second', 'p_review', 'Review', 'Review it', 'review', 'codex',
            'ro', 2, 'queued', 1, 'Owner', 3, 3, 'j_old')`
      );
      await t.store.run(
        `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, job_id, state, created_at, expires_at)
         VALUES ('choice', 'STOP', 'orchestrator.decision', 'Stop?', ?, 'token:orchestrator',
            'j_old', 'pending', 3, 100000)`,
        [
          JSON.stringify({
            work_ref: 'j_old',
            options: [
              {
                label: 'Stop',
                action: { type: 'cancel_review', workItem: 'j_old' },
              },
              { label: 'Keep going' },
            ],
          }),
        ]
      );
      await t.store.run(
        'INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES (?, 1, NULL)',
        [deleted ? 'j_first' : 'j_old']
      );
      if (deleted) {
        await t.store.run(
          "INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES ('j_second', 1, 4)"
        );
        await t.store.run("DELETE FROM jobs WHERE id = 'j_old'");
      }

      await migrate(t.store);
      for (const id of ['j_first', 'j_second']) {
        const grant = await reviewGrants({ store: t.store }, id);
        assert.deepEqual(grant, {
          root: 'j_old',
          extra: 1,
          cancelled: deleted,
        });
      }
      const approval = await t.store.get(
        "SELECT review_series_id FROM approvals WHERE id = 'choice'"
      );
      assert.equal(approval?.review_series_id, 'j_old');
    });
  }
}

const actor = { by: 'token:orchestrator' };

/**
 * Files a review decision for the named job.
 * @param {Services} services - Approval service
 * @param {string} workItem - Job to review
 * @param {'cancel_review' | 'extend_review_cap'} type - Review action
 * @returns {Promise<Approval>}
 */
const fileReviewAction = ({ approvals }, workItem, type) =>
  approvals.createDecision(
    {
      title: 'Review decision',
      context: 'Decide what to do about the series.',
      work_ref: workItem,
      options: [
        {
          label: 'Choose',
          consequence: 'Apply the change',
          action: { type, workItem },
        },
        { label: 'Defer', consequence: 'Leave the reviews alone' },
      ],
    },
    actor
  );

/**
 * Answers a review decision as an owner.
 * @param {ApprovalsService} approvals - Approval service
 * @param {string} ref - The decision to answer
 * @returns {Promise<Approval & { selfDecision: boolean; }>}
 */
const choose = (approvals, ref) =>
  approvals.decide(ref, {
    by: 'Owner',
    approve: true,
    via: 'web',
    roles: ['owner'],
    option: 'Choose',
  });

/**
 * Reproduces the storage at an upgrade boundary without running an old daemon.
 * @param {Store} store - Fixture store
 * @param {boolean} beforeSeries - Whether 042 had been applied
 */
const restoreLegacyReviewSchema = async (store, beforeSeries) => {
  await store.exec(`
    DROP TABLE review_extensions;
    DROP TABLE IF EXISTS legacy_review_series;
    CREATE TABLE review_extensions (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      rounds INTEGER NOT NULL,
      cancelled_at BIGINT
    );
    ALTER TABLE approvals DROP COLUMN review_series_id;
    DELETE FROM schema_migrations WHERE id = '054_durable_review_series';
  `);
  if (beforeSeries) {
    await store.exec(`
      DROP INDEX jobs_review_series;
      ALTER TABLE jobs DROP COLUMN review_series_id;
      DELETE FROM schema_migrations WHERE id = '053_review_series';
    `);
  }
};

/**
 * Creates two legacy reviews whose shared source is later deleted.
 * @param {TestServices} t - Fixture
 * @param {boolean} intermediate - Whether the reviews follow a fix or rerun a review
 * @returns {Promise<{ project: Project;
 * root: Job;
 * removed: Job;
 * first: Job;
 * second: Job;
 * }>}
 */
const seedReviewSeries = async (t, intermediate) => {
  const { queue } = t.services;
  const project = await createProject(t.services);
  const work = { project: project.id, title: 'Work', prompt: 'Review it.' };
  const root = await queue.enqueue(
    { ...work, kind: intermediate ? 'agent' : 'review' },
    actor
  );
  await queue.cancel(root.id, actor);

  let removed = root;
  if (intermediate) {
    removed = await queue.enqueue({ ...work, parentId: root.id }, actor);
    await queue.cancel(removed.id, actor);
  }
  const next = () =>
    intermediate
      ? queue.enqueue({ ...work, kind: 'review', parentId: removed.id }, actor)
      : queue.rerun(root.id, actor);
  const first = await next();
  const second = await next();
  return { project, root, removed, first, second };
};

for (const driver of DRIVERS) {
  for (const scenario of ['rerun source', 'fix', 'fix then root']) {
    it(`enforces Stop after upgrading with a deleted ${scenario} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, queue } = t.services;
      const intermediate = scenario !== 'rerun source';
      const { project, root, removed, first } = await seedReviewSeries(
        t,
        intermediate
      );
      const decision = await fileReviewAction(
        t.services,
        intermediate ? root.id : first.id,
        'cancel_review'
      );
      await restoreLegacyReviewSchema(t.store, !intermediate);
      if (intermediate) {
        await t.store.run('UPDATE jobs SET review_series_id = NULL');
      }
      await t.store.run('DELETE FROM jobs WHERE id = ?', [removed.id]);
      await migrate(t.store);

      if (scenario === 'fix then root') {
        const deleted = await t.services.jobs.remove({ ids: [root.id] }, actor);
        assert.equal(deleted.deleted, 1);
        const visible = await approvals.list({ projectIds: [project.id] });
        assert.ok(visible.some(approval => approval.id === decision.id));
      }
      if (intermediate) {
        await assert.rejects(
          choose(approvals, decision.ref),
          /Review series ancestry could not be recovered/
        );
        const pending = await approvals.get(decision.ref);
        assert.equal(pending.state, 'pending');
        const detached = await fileReviewAction(
          t.services,
          first.id,
          'cancel_review'
        );
        await choose(approvals, detached.ref);
      }
      await choose(approvals, decision.ref);
      const lease = await queue.lease({ nodeId: t.nodeId });
      assert.equal(lease, null);
    });
  }

  it(`holds a detached review when a retained Stop predates upgrade (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const { root, removed } = await seedReviewSeries(t, true);
    await restoreLegacyReviewSchema(t.store, false);
    await t.store.run('UPDATE jobs SET review_series_id = NULL');
    await t.store.run(
      'INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES (?, 0, ?)',
      [root.id, t.clock.now()]
    );
    await t.store.run('DELETE FROM jobs WHERE id = ?', [removed.id]);
    await migrate(t.store);
    const leased = await queue.lease({ nodeId: t.nodeId });
    assert.equal(leased, null);
  });

  for (const lastAction of ['extension', 'stop', 'distinct extensions']) {
    it(`keeps a later ${lastAction} when merging copied review grants (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { approvals, queue } = t.services;
      const { root, first, second } = await seedReviewSeries(t, false);
      const extension = await fileReviewAction(
        t.services,
        first.id,
        'extend_review_cap'
      );
      const distinct = lastAction === 'distinct extensions';
      const stop = await fileReviewAction(
        t.services,
        second.id,
        distinct ? 'extend_review_cap' : 'cancel_review'
      );
      const stopped = lastAction === 'stop';

      await restoreLegacyReviewSchema(t.store, false);
      await t.store.run('DELETE FROM jobs WHERE id = ?', [root.id]);
      const extensionAt = t.clock.now() + (stopped ? 1 : 2);
      const stopAt = t.clock.now() + (stopped ? 2 : 1);
      await t.store.run(
        'INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES (?, 1, NULL), (?, ?, ?)',
        [first.id, second.id, distinct ? 1 : 0, distinct ? null : stopAt]
      );
      for (const [decision, at] of /** @type {const} */ ([
        [extension, extensionAt],
        [stop, stopAt],
      ])) {
        await t.store.run(
          `UPDATE approvals SET state = 'approved', decided_at = ?, decided_via = 'web', detail = ?
           WHERE id = ?`,
          [
            at,
            JSON.stringify({ ...decision.detail, choice: 'Choose' }),
            decision.id,
          ]
        );
      }

      await migrate(t.store);
      for (const job of [first, second]) {
        const grant = await approvals.reviewAllowance(job.id);
        assert.deepEqual(
          { root: grant.root, extra: grant.extra, cancelled: grant.cancelled },
          { root: root.id, extra: distinct ? 2 : 1, cancelled: stopped }
        );
      }
      if (distinct) {
        await t.store.run(
          'UPDATE review_extensions SET rounds = 1 WHERE job_id = ?',
          [root.id]
        );
        await t.store.run(
          "DELETE FROM schema_migrations WHERE id = '056_reconcile_review_grants'"
        );
        await migrate(t.store);
        const repaired = await approvals.reviewAllowance(first.id);
        assert.equal(repaired.extra, 2);
      }
      const lease = await queue.lease({ nodeId: t.nodeId });
      assert.equal(lease?.id, stopped ? undefined : first.id);
    });
  }
}
