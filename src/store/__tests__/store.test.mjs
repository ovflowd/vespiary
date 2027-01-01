import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createLogger } from '#core/logger.mjs';
import {
  createTestSchema,
  createTestStore,
  DRIVERS,
  PG_URL,
} from '#test/stores.mjs';

import { readStoreTime } from '../index.mjs';
import { migrate } from '../migrate.mjs';
import * as grokPermissions from '../migrations/073_grok_permissions.mjs';
import { MIGRATIONS } from '../migrations/index.mjs';
import { openPostgresStore } from '../postgres.mjs';
import * as legacyHistory from './legacy-installation-history.mjs';

/** @import { Queryable } from '../types.d.ts' */

/** Expected upgrade history, independent of the production registry. */
const EXPECTED_UPGRADE_MIGRATIONS = Object.freeze([
  '032_actor_people',
  '033_typed_requests',
  '034_request_principal',
  '035_request_waiting',
  '036_legacy_request_approvals',
  '037_review_report_privacy',
  '038_job_memory',
  '039_review_autopilot',
  '040_review_attempt',
  '041_review_cutoff',
  '042_personal_context_owners',
  '043_reply_project',
  '044_installation_history',
  '045_review_followups',
  '046_notification_activity',
  '047_legacy_chat_aggregates',
  '048_chat_reply_permissions',
  '049_decisions',
  '050_typed_decisions',
  '051_legacy_decision_answers',
  '052_recover_decision_answers',
  '053_review_series',
  '054_durable_review_series',
  '055_decision_recipient',
  '056_reconcile_review_grants',
  '057_project_revision',
  '058_tunnel_sessions',
  '059_ci',
  '060_review_convergence_mode',
  '061_followup_actions',
  '062_install_receipts',
  '063_merge_queue',
  '064_standing_approvals',
  '065_setup_wizard',
  '066_followup_export',
  '067_job_relations',
  '068_issue_links',
  '069_pending_deliveries',
  '070_git_host_grants',
  '071_issue_endpoints',
  '072_hot_reads',
  '073_grok_permissions',
  '074_memory_versions',
  '077_alert_lifecycle',
  '078_followup_triage',
  '079_approvals_in_dm_notice',
  '080_perplexity_opt_in',
  '081_enqueue_default',
  '082_checked_out_base',
  '083_followup_identity',
  '084_followup_alias_sources',
  '085_access_groups',
  '086_person_tokens',
  '087_person_git',
  '088_landing_rules',
  '089_confirming_passkey',
  '090_approval_project',
  '091_chat_conversations',
  '092_push_devices',
  '093_first_fix',
  '094_approval_job_index',
  '095_ci_steps',
  '097_ci_repairs',
  '100_check_history',
  '101_followup_filers',
  '102_job_waits',
  '103_text_search',
  '104_page_sums',
  '105_check_history_stopped',
  '106_encrypted_chats',
  '107_retired_role_tokens',
  '108_new_install_gate_repair',
  '109_stored_tasks',
  '110_task_links',
  '111_confirmation_window',
  '112_converted_tokens',
  '113_identity_proofs',
  '114_linked_job_statistics',
  '115_task_states',
  '116_token_guard',
  '117_git_links',
  '119_task_boards',
  '121_project_git_accounts',
  '122_board_card_added',
  '123_task_goals',
  '124_token_holds',
  '127_token_boxes',
  '138_job_commit_index',
]);

const TABLES = [
  'settings',
  'secrets',
  'accounts',
  'projects',
  'jobs',
  'job_results',
  'memories',
  'memory_jobs',
  'memory_versions',
  'job_personal_context',
  'events',
  'usage',
  'samples',
  'nodes',
  'tunnel_sessions',
  'leases',
  'requests',
  'replies',
  'board',
  'people',
  'link_codes',
  'approvals',
  'approval_messages',
  'job_waits',
  'tasks',
  'boards',
  'board_cards',
  'task_goals',
  'webauthn_credentials',
  'web_sessions',
  'push_devices',
  'setup_state',
  'registration_invites',
  'api_tokens',
  'audit',
  'installation_history',
  'kv',
];

/**
 * @param {string} approvalId - The approval of the hold
 * @param {boolean} [released] - Whether it was answered
 * @returns {string} The metadata of a job with a runner hold
 */
const hold = (approvalId, released) =>
  JSON.stringify({ runnerHold: { approvalId, released } });

for (const driver of DRIVERS) {
  describe(`store (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestStore>>} */
    let t;
    beforeEach(async () => {
      t = await createTestStore(driver);
    });
    afterEach(() => t.cleanup());

    if (driver === 'sqlite') {
      it('preserves unreadable Grok settings during upgrade', async () => {
        for (const value of [
          '{bad',
          'null',
          '{}',
          '{"grok":{"extraArgs":42}}',
        ]) {
          await using fresh = await createTestStore(driver, { migrate: false });
          await migrate(fresh.store, {
            migrations: MIGRATIONS.filter(({ id }) => id < '073'),
          });
          await fresh.store.run(
            "INSERT INTO settings (key,value,version,updated_at) VALUES ('providers',?,1,1)",
            [value]
          );
          await migrate(fresh.store);
          const row = await fresh.store.get(
            "SELECT value,version FROM settings WHERE key='providers'"
          );
          assert.equal(row?.value, value);
          assert.equal(row?.version, 1);
        }
      });
    }

    it('removes legacy Grok approvals while keeping other provider settings', async () => {
      const fresh = await createTestStore(driver, { migrate: false });
      await t.cleanup();
      t = fresh;
      await migrate(t.store, {
        migrations: MIGRATIONS.filter(({ id }) => id < '073'),
      });
      const claude = { permissionMode: 'bypassPermissions' };
      const grok = {
        command: '/opt/grok',
        env: { GROK_THEME: 'dark' },
        extraArgs: [
          '--always-approve',
          '--yolo',
          '--dangerously-skip-permissions',
          '--permission-mode',
          'bypassPermissions',
          '--allow',
          'Bash',
          '--allowedTools=Bash',
          '--allowed-tools',
          'Bash',
          '--sandbox=disabled',
          '--tools',
          'write',
          '--deny=Read',
          '--disallowedTools',
          'Edit',
          '--disallowed-tools=Edit',
          '--quiet',
          '--permission-mode=bypassPermissions',
        ],
      };
      await t.store.run(
        "INSERT INTO settings (key,value,version,updated_at) VALUES ('providers',?,1,1)",
        [JSON.stringify({ claude, grok })]
      );
      await migrate(t.store);
      await grokPermissions.backfill(t.store);
      const row = await t.store.get(
        "SELECT value,version FROM settings WHERE key='providers'"
      );
      assert.equal(row?.version, 2);
      assert.deepEqual(
        typeof row.value === 'string' ? JSON.parse(row.value) : row.value,
        { claude, grok: { ...grok, extraArgs: ['--quiet'] } }
      );
    });

    it('accepts approval answers in private messages after the upgrade', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, {
        migrations: MIGRATIONS.filter(({ id }) => id < '079'),
      });
      const messaging = {
        channels: [{ id: 'telegram', platform: 'telegram' }],
        approvals: { timeoutSec: 300, inDm: false, reactions: false },
      };
      await store.run(
        "INSERT INTO settings (key,value,version,updated_at) VALUES ('messaging',?,1,1)",
        [JSON.stringify(messaging)]
      );
      await migrate(store);
      const row = await store.get(
        "SELECT value,version FROM settings WHERE key='messaging'"
      );
      assert.equal(row?.version, 2);
      assert.deepEqual(
        typeof row.value === 'string' ? JSON.parse(row.value) : row.value,
        { ...messaging, approvals: { ...messaging.approvals, inDm: true } }
      );
    });

    it('expires week-old alerts and leaves the rest to the daemon', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const before = MIGRATIONS.filter(({ id }) => id < '077');
      await migrate(store, { migrations: before });
      const week = 604_800_000;
      for (const [at, type] of /** @type {const} */ ([
        [0, 'alert'],
        [1, 'alert'],
        [0, 'job.failed'],
        [week + 1, 'job.failed'],
      ])) {
        await store.run(
          'INSERT INTO events (at, type, node_id) VALUES (?, ?, ?)',
          [at, type, 'old']
        );
      }
      await migrate(store);
      const rows = await store.all(
        'SELECT alert_reason, alert_closed_at FROM events ORDER BY id'
      );
      assert.deepEqual(
        rows.map(row => [
          row.alert_reason,
          row.alert_closed_at && Number(row.alert_closed_at),
        ]),
        [
          ['Expired', 0],
          [null, null],
          [null, null],
          [null, null],
        ]
      );
    });

    it('applies every migration once', async () => {
      const fresh = await createTestStore(driver, { migrate: false });
      await t.cleanup();
      t = fresh;
      const first = await migrate(t.store);
      assert.deepEqual(
        first,
        MIGRATIONS.map(migration => migration.id)
      );
      // Numbers are reserved per change, so a gap is fine. A repeat is not.
      const numbers = first.map(id => Number(id.split('_')[0]));
      for (const [index, number] of numbers.entries()) {
        assert.ok(number > (numbers[index - 1] ?? 0), first[index]);
      }
      const review = first.indexOf('016_review_install');
      assert.ok(review >= 0);
      assert.deepEqual(first.slice(review + 1), [
        '017_paging',
        '018_serial_queue',
        '019_account_verification',
        '020_account_failure',
        '021_credential_revision',
        '022_request_followups',
        '023_notification_access',
        '024_notification_roles',
        '025_request_revision',
        '026_memories',
        '027_memory_suggestions',
        '028_job_personal_context',
        '029_effort',
        '030_audit_publication',
        '031_chat_projects',
        ...EXPECTED_UPGRADE_MIGRATIONS,
      ]);
      const second = await migrate(t.store);
      assert.deepEqual(second, []);
      for (const table of TABLES) {
        const row = await t.store.get(`SELECT COUNT(*) AS n FROM ${table}`);
        // Only what a new installation starts with: the landing approval rule
        // and the repair of failed checks.
        assert.equal(row?.n, table === 'settings' ? 2 : 0, table);
      }
    });

    for (const [current, previous] of [
      ['039_review_autopilot', '030_review_autopilot'],
      ['040_review_attempt', '031_review_attempt'],
    ]) {
      it(`recognizes legacy review migration ${previous}`, async () => {
        const { store } = t;
        await store.run('UPDATE schema_migrations SET id=? WHERE id=?', [
          previous,
          current,
        ]);
        const applied = await migrate(store);
        assert.deepEqual(applied, []);
      });
    }

    it('carries open runner holds over to job waits', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, {
        migrations: MIGRATIONS.filter(({ id }) => id < '102'),
      });
      const jobs = {
        parked: ['parked', hold('a_one')],
        cancelled: ['cancelled', hold('a_two', false)],
        released: ['queued', hold('a_three', true)],
        unnamed: ['parked', hold('')],
        plain: ['queued', '{}'],
        ...(driver === 'sqlite' && { broken: ['parked', '{bad'] }),
      };
      for (const [id, [state, metadata]] of Object.entries(jobs)) {
        await store.run(
          `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank,
            state, max_attempts, created_by, created_at, updated_at, metadata)
           VALUES (?,'p','t','t','agent','codex','ro',1,?,1,'user',1,7,?)`,
          [id, state, metadata]
        );
      }
      await store.run(
        `INSERT INTO approvals (id, ref, kind, summary, detail, requested_by, state, created_at, expires_at)
         VALUES ('a_one','A-1','runner.job','s','{}','x','pending',1,2)`
      );
      await migrate(store);
      const waits = await store.all(
        'SELECT job_id, kind, ref, created_at, done_at FROM job_waits ORDER BY job_id'
      );
      assert.deepEqual(
        waits.map(row => ({ ...row, created_at: Number(row.created_at) })),
        [
          ['cancelled', 'a_two'],
          ['parked', 'a_one'],
        ].map(([job_id, ref]) => ({
          job_id,
          kind: 'runner',
          ref,
          created_at: 7,
          done_at: null,
        }))
      );
      const approval = await store.get(
        'SELECT answered, server_filed FROM approvals'
      );
      assert.deepEqual({ ...approval }, { answered: null, server_filed: 0 });
    });

    it('deduplicates queue rows without losing an uncertain landing', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, {
        migrations: MIGRATIONS.slice(
          0,
          MIGRATIONS.findIndex(m => m.id === '063_merge_queue')
        ),
      });
      const old = {
        id: 'job',
        state: 'waiting',
        reviewedAt: 1,
        inspected: 'tip',
      };
      const entries = [
        old,
        { ...old, reviewedAt: 2 },
        { ...old, id: 'other', state: 'unknown: verify' },
        { ...old, id: 'other', reviewedAt: 3 },
      ];
      await store.run(
        "INSERT INTO kv(namespace,key,value,updated_at) VALUES ('merge.queue','queue',?,1)",
        [JSON.stringify({ entries, sweepAt: 12 })]
      );
      await migrate(store);
      const saved = await store.get(
        "SELECT value FROM kv WHERE namespace='merge.queue' AND key='queue'"
      );
      assert.deepEqual(JSON.parse(String(saved?.value)), {
        entries: [
          { id: 'job', state: 'waiting', reviewedAt: 2 },
          { id: 'other', state: 'unknown: verify', reviewedAt: 1 },
        ],
      });
    });

    it('keeps existing chat and its read position in the original conversation', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const index = MIGRATIONS.findIndex(
        m => m.id === '091_chat_conversations'
      );
      await migrate(store, { migrations: MIGRATIONS.slice(0, index) });
      await store.run(
        "INSERT INTO people (id,name,roles,identities,created_at) VALUES ('p','Pat','[]','{}',1)"
      );
      await store.run(
        `INSERT INTO web_chat_messages (person_id,direction,kind,text,parts,created_at)
         VALUES ('p','in','text','Before upgrade','[]',1)`
      );
      await store.run(
        "INSERT INTO web_chat_reads (person_id,read_id,updated_at) VALUES ('p',1,1)"
      );
      await migrate(store);
      const row = await store.get(
        `SELECT conversation_id, text, read_id FROM web_chat_messages
         JOIN web_chat_reads USING (person_id) WHERE cleared = 0`
      );
      assert.equal(row?.conversation_id, 'main');
      assert.equal(row?.text, 'Before upgrade');
      assert.equal(Number(row?.read_id), 1);
    });

    it('finds the approvals of one job by index', async () => {
      await using fresh = await createTestStore(driver);
      const { store } = fresh;
      const sqlite = driver === 'sqlite';
      const find = sqlite
        ? `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`
        : `SELECT 1 FROM pg_indexes WHERE schemaname = current_schema()
           AND indexname = ?`;
      const index = await store.get(find, ['approvals_job']);
      assert.ok(index);
      if (sqlite) {
        const [step] = await store.all(
          `EXPLAIN QUERY PLAN SELECT * FROM approvals
           WHERE state <> 'pending' AND job_id = ? ORDER BY id DESC LIMIT 200`,
          ['j_one']
        );
        assert.match(String(step.detail), /USING INDEX approvals_job/);
      }
    });

    it('adds CI to a database already on main', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const main = MIGRATIONS.findIndex(m => m.id === '058_tunnel_sessions');
      assert.ok(main >= 0);
      await migrate(store, { migrations: MIGRATIONS.slice(0, main + 1) });
      await store.all('SELECT required_projects FROM web_chat_messages');
      await store.all('SELECT actor_person_id FROM audit');
      await store.all('SELECT review_cutoff_at FROM jobs');
      const applied = await migrate(store);
      assert.deepEqual(applied.slice(0, 3), [
        '059_ci',
        '060_review_convergence_mode',
        '061_followup_actions',
      ]);
      assert.equal(applied.at(-1), '138_job_commit_index');
      await store.all('SELECT checked_out_base FROM jobs');
      await store.all('SELECT due FROM ci_watch');
      await store.all('SELECT result FROM ci_results');
    });

    it('recovers only explicit owner reviews from older standalone installs', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, { migrations: MIGRATIONS.slice(0, 58) });
      for (const kind of ['claude', 'codex']) {
        const data = {
          kind,
          version: 'old',
          via: 'socket',
          person: 'cli',
          challengeId: 'challenge',
          termsAccepted: kind === 'claude',
        };
        await store.run(
          "INSERT INTO audit (id,at,actor,via,action,target,data) VALUES (?,1,'cli','socket','integration.terms',?,?)",
          [kind, kind, JSON.stringify(data)]
        );
      }
      await migrate(store);
      const rows = await store.all(
        "SELECT key,value FROM kv WHERE namespace = 'integration.terms'"
      );
      assert.deepEqual(
        rows.map(row => row.key),
        ['claude:install']
      );
      assert.equal(JSON.parse(rows[0].value).version, 'old');
    });

    it('backfills installation events once across the audit publication upgrade', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, { migrations: MIGRATIONS.slice(0, 29) });
      for (const action of [
        'models.finished',
        'git.account.signin',
        'token.create',
      ]) {
        await store.run(
          "INSERT INTO audit (id,at,actor,via,action) VALUES (?,1,'owner','cli',?)",
          [action, action]
        );
      }
      await migrate(store, { migrations: MIGRATIONS.slice(0, 30) });
      await store.run(
        "INSERT INTO audit (id,at,actor,via,action) VALUES ('new',2,'owner','cli','mcp-server.save')"
      );
      await migrate(store);
      await migrate(store);
      await store.run('DELETE FROM audit');
      const history = await store.all(
        'SELECT id FROM installation_history ORDER BY id'
      );
      assert.deepEqual(
        history.map(row => row.id),
        ['git.account.signin', 'models.finished', 'new']
      );
    });

    it('upgrades 030_installation_history without losing or duplicating events', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, {
        migrations: [...MIGRATIONS.slice(0, 29), legacyHistory],
      });
      const insert =
        "INSERT INTO audit (id,at,actor,via,action) VALUES (?,1,'owner','cli',?)";
      await store.run(insert, ['pruned', 'models.finished']);
      await store.run("DELETE FROM audit WHERE id = 'pruned'");
      await store.run(insert, ['existing', 'mcp-server.install']);
      await store.run(insert, ['missing', 'git.account.signin']);
      const before = await store.all(
        'SELECT id FROM installation_history ORDER BY id'
      );
      assert.deepEqual(
        before.map(row => row.id),
        ['existing', 'pruned']
      );

      const applied = await migrate(store);
      assert.deepEqual(
        [applied[0], applied.at(-1)],
        ['030_audit_publication', '138_job_commit_index']
      );
      await store.run(insert, ['new', 'git.account.signin']);
      const repeated = await migrate(store);
      assert.deepEqual(repeated, []);
      const history = await store.all(
        'SELECT id FROM installation_history ORDER BY id'
      );
      assert.deepEqual(
        history.map(row => row.id),
        ['existing', 'missing', 'new', 'pruned']
      );
    });

    it('adds actor links after audit publication and chat projects', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const previous = await migrate(store, {
        migrations: MIGRATIONS.slice(0, 31),
      });
      assert.deepEqual(previous.slice(-2), [
        '030_audit_publication',
        '031_chat_projects',
      ]);
      const applied = await migrate(store);
      assert.deepEqual(applied, EXPECTED_UPGRADE_MIGRATIONS);
      await store.all('SELECT publication, actor_person_id FROM audit');
      await store.all('SELECT decider_person_id FROM approvals');
    });

    it('upgrades release and development issue ledgers without replaying DDL', async () => {
      for (const development of [false, true]) {
        await using fresh = await createTestStore(driver, { migrate: false });
        const { store } = fresh;
        const migrations = MIGRATIONS.slice(0, development ? 31 : 43);
        if (development) {
          migrations.push({
            ...MIGRATIONS[
              MIGRATIONS.findIndex(m => m.id === '068_issue_links')
            ],
            id: '032_issue_links',
          });
        }
        await migrate(store, { migrations });
        await migrate(store);
        await store.all('SELECT project_id FROM replies');
        await store.all('SELECT issue_links, review_root FROM jobs');
        await store.all('SELECT pending FROM issue_deliveries');
        const repeated = await migrate(store);
        assert.deepEqual(repeated, []);
      }
    });

    for (const [history, count] of Object.entries({
      'rc.4': 42,
      release: 41,
      '032_project_revision': 31,
      '043_project_revision': 42,
      development: 31,
      'early development': 31,
    })) {
      it(`resumes the migration ledger from ${history}`, async () => {
        await using fresh = await createTestStore(driver, { migrate: false });
        const { store } = fresh;
        const earlier = MIGRATIONS.slice(0, count);
        await migrate(store, { migrations: earlier });
        const hasRevision = history.endsWith('_project_revision');
        if (hasRevision) {
          await migrate(store, {
            migrations: [{ ...MIGRATIONS[56], id: history }],
          });
        } else if (earlier.length === 31) {
          const migrations = MIGRATIONS.slice(38, 40).map(m => ({
            ...m,
            id: String(
              history === 'development' ? m.developmentId : m.previousId
            ),
          }));
          await migrate(store, { migrations });
        }
        const applied = await migrate(store);
        if (hasRevision) {
          assert.deepEqual(
            applied,
            MIGRATIONS.slice(count)
              .filter(m => m.id !== '057_project_revision')
              .map(m => m.id)
          );
        } else {
          assert.equal(applied.includes('039_review_autopilot'), false);
          assert.equal(applied.includes('040_review_attempt'), false);
          assert.equal(applied.at(-1), '138_job_commit_index');
        }
        await store.all('SELECT revision FROM projects');
        await store.all(
          'SELECT connection, connection_revision FROM git_accounts'
        );
        await store.all(
          'SELECT review_root,review_attempt,review_cutoff_at FROM jobs'
        );
        const repeated = await migrate(store);
        assert.deepEqual(repeated, []);
      });
    }

    it('adds the fixes of 0.1.3 to a database of a 0.2.0 build', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const release = MIGRATIONS.findIndex(m => m.id === '081_enqueue_default');
      const ours = MIGRATIONS.slice(release + 4);
      await migrate(store, {
        migrations: [
          ...MIGRATIONS.slice(0, release),
          // What came after that build has no number of its own there.
          ...ours
            .filter(m => m.developmentId)
            .map(m => ({ ...m, id: String(m.developmentId) })),
        ],
      });
      const applied = await migrate(store);
      assert.deepEqual(applied, [
        '081_enqueue_default',
        '082_checked_out_base',
        '083_followup_identity',
        '084_followup_alias_sources',
        '094_approval_job_index',
        '095_ci_steps',
        '097_ci_repairs',
        '100_check_history',
        '101_followup_filers',
        '102_job_waits',
        '103_text_search',
        '104_page_sums',
        '105_check_history_stopped',
        '106_encrypted_chats',
        '107_retired_role_tokens',
        '108_new_install_gate_repair',
        '109_stored_tasks',
        '110_task_links',
        '111_confirmation_window',
        '112_converted_tokens',
        '113_identity_proofs',
        '114_linked_job_statistics',
        '115_task_states',
        '116_token_guard',
        '117_git_links',
        '119_task_boards',
        '121_project_git_accounts',
        '122_board_card_added',
        '123_task_goals',
        '124_token_holds',
        '127_token_boxes',
        '138_job_commit_index',
      ]);
      const repeated = await migrate(store);
      assert.deepEqual(repeated, []);
    });

    it('saves a state on the tasks there are', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      const at = MIGRATIONS.findIndex(m => m.id === '115_task_states');
      await migrate(store, { migrations: MIGRATIONS.slice(0, at) });
      await store.run(
        "INSERT INTO projects (id, name, source_kind, source, created_at) VALUES ('p', 'p', 'path', '/p', 1)"
      );
      for (const [id, stage, person, job] of [
        ['a', 'open', null, null],
        ['b', 'open', 'sam', null],
        ['c', 'done', null, 'j_1'],
        ['d', 'dropped', null, null],
        ['e', 'open', null, 'j_2'],
      ]) {
        await store.run(
          `INSERT INTO tasks (id, project_id, title, rank, writers, created_by,
             created_at, updated_at, stage, person_id, job_id)
           VALUES (?, 'p', 'x', 1, '[]', 'cli', 1, 1, ?, ?, ?)`,
          [id, stage, person, job]
        );
      }

      await migrate(store);

      const rows = await store.all(
        'SELECT state, startable, revision, updated_at FROM tasks ORDER BY id'
      );
      assert.deepEqual(
        rows.map(row => [
          row.state,
          Number(row.startable),
          Number(row.revision),
          Number(row.updated_at),
        ]),
        [
          ['todo', 1, 1, 1],
          ['todo', 0, 1, 1],
          ['done', 0, 1, 1],
          ['left-out', 0, 1, 1],
          ['needs-you', 0, 1, 1],
        ]
      );
    });

    it('gives a migration more time than a statement', async test => {
      if (driver !== 'postgres') {
        test.skip('only PostgreSQL has such a limit');
        return;
      }
      await using schema = await createTestSchema(String(PG_URL));
      const limits = { statementMs: 500 };
      const limited = openPostgresStore({ url: schema.url, limits });
      const migrations = [
        {
          id: 'slow',
          sqlite: '',
          postgres: 'SELECT pg_sleep(0.7)',
          /**
           * Is slow too.
           * @param {Queryable} db - The migration's transaction
           * @returns {Promise<void>}
           */
          backfill: db => db.exec('SELECT pg_sleep(0.7)'),
          repeatBackfill: true,
        },
      ];
      try {
        await assert.rejects(limited.exec('SELECT pg_sleep(0.7)'), {
          code: '57014',
        });
        const applied = await migrate(limited, { migrations });
        assert.deepEqual(applied, ['slow']);
        const repeated = await migrate(limited, { migrations });
        assert.deepEqual(repeated, []);
        const limit = await limited.get('SHOW statement_timeout');
        assert.equal(limit?.statement_timeout, '500ms');
      } finally {
        await limited.close();
      }
    });

    it('logs each migration an upgrade applies, with its time', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      /** @type {{ msg: string, migration: string, ms?: number }[]} */
      const lines = [];
      const log = createLogger({
        level: 'info',
        destination: { write: line => lines.push(JSON.parse(line)) },
      });
      await migrate(fresh.store, {
        migrations: MIGRATIONS.slice(0, -2),
        log,
      });
      assert.equal(lines.length, 0);

      await migrate(fresh.store, { log });

      assert.deepEqual(
        lines.map(line => [line.msg, line.migration, typeof line.ms]),
        MIGRATIONS.slice(-2).flatMap(({ id }) => [
          ['applying migration', id, 'undefined'],
          ['applied migration', id, 'number'],
        ])
      );
    });

    it('resumes migrations after 032_git_host_grants', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const grants = MIGRATIONS.find(m => m.id === '070_git_host_grants');
      assert.ok(grants);
      await migrate(fresh.store, {
        migrations: [
          ...MIGRATIONS.slice(0, 31),
          { ...grants, id: '032_git_host_grants' },
        ],
      });
      const applied = await migrate(fresh.store);
      assert.equal(applied.includes(grants.id), false);
      await fresh.store.all(
        'SELECT connection, connection_revision FROM git_accounts'
      );
      const repeated = await migrate(fresh.store);
      assert.deepEqual(repeated, []);
    });

    it('upgrades the serial queue schema with the account migrations in order', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const queue = MIGRATIONS.findIndex(m => m.id === '018_serial_queue');
      assert.ok(queue >= 0);
      await migrate(fresh.store, {
        migrations: MIGRATIONS.slice(0, queue + 1),
      });
      const applied = await migrate(fresh.store);
      assert.deepEqual(applied.slice(0, 3), [
        '019_account_verification',
        '020_account_failure',
        '021_credential_revision',
      ]);
      const repeated = await migrate(fresh.store);
      assert.deepEqual(repeated, []);
    });

    it('upgrades from credential revision to request follow-ups', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const previous = await migrate(fresh.store, {
        migrations: MIGRATIONS.slice(0, 21),
      });
      assert.deepEqual(previous.slice(-2), [
        '020_account_failure',
        '021_credential_revision',
      ]);
      const applied = await migrate(fresh.store);
      assert.equal(applied[0], '022_request_followups');
      await fresh.store.all('SELECT parent_request_id FROM requests');
      await fresh.store.all('SELECT platform_message_id FROM replies');
    });

    it('scopes existing replies to their job project on upgrade', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, { migrations: MIGRATIONS.slice(0, 42) });
      await store.run(
        `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode, rank,
          state, max_attempts, created_by, created_at, updated_at)
         VALUES ('job','private','t','t','agent','codex','ro',1,'succeeded',1,'user',1,1)`
      );
      await store.run(
        `INSERT INTO requests (id,title,text,source,from_label,job_id,status,created_at,updated_at)
         VALUES ('a','t','t','web','user','job','open',1,1),
                ('b','t','t','chat','user',NULL,'open',1,1)`
      );
      await store.run(
        `INSERT INTO replies (id, request_id, text, by, at, delivered_at)
         VALUES ('1','a','secret','agent',1,2), ('2','b','general','agent',1,NULL)`
      );
      await migrate(store);
      const replies = await store.all(
        'SELECT project_id FROM replies ORDER BY id'
      );
      assert.deepEqual(
        replies.map(row => row.project_id),
        ['private', null]
      );
    });

    it('preserves audit history on upgrade and never reuses a pruned position', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      const { store } = fresh;
      await migrate(store, { migrations: MIGRATIONS.slice(0, 29) });
      const insert = `INSERT INTO audit (id, at, actor, via, action)
        VALUES (?, 1, 'tester', 'cli', 'test')`;
      await store.run(insert, ['au_3']);
      await store.run(insert, ['au_2']);
      await migrate(store);
      await store.run(insert, ['au_1']);
      const rows = await store.all(
        'SELECT id, publication FROM audit ORDER BY publication'
      );
      assert.deepEqual(
        rows.map(row => [row.id, row.publication]),
        [
          ['au_2', 1],
          ['au_3', 2],
          ['au_1', 3],
        ]
      );
      await store.run('DELETE FROM audit');
      await store.run(insert, ['au_4']);
      const next = await store.get('SELECT publication FROM audit');
      assert.equal(next?.publication, 4);
    });

    it('preserves the review cutoff across an upgrade after job metadata changed', async () => {
      await using fresh = await createTestStore(driver, { migrate: false });
      await migrate(fresh.store, { migrations: MIGRATIONS.slice(0, 40) });
      for (const id of ['with-audit', 'with-event', 'without-audit']) {
        await fresh.store.run(
          `INSERT INTO jobs (id, project_id, title, prompt, kind, provider, mode,
            state, rank, max_attempts, created_by, created_at, updated_at, review_status)
           VALUES (?, 'p', 'work', 'edit', 'agent', 'codex', 'rw',
            'succeeded', 0, 1, 'test', 1, 4, 'stopped')`,
          [id]
        );
      }
      await fresh.store.run(
        `INSERT INTO audit (id, at, actor, via, action, target, data)
         VALUES ('a1', 2, 'review-autopilot', 'daemon', 'review.transition', 'with-audit', ?)`,
        [JSON.stringify({ status: 'stopped' })]
      );
      for (const [at, status] of [
        [2, 'stopped'],
        [3, 'blocked'],
      ]) {
        await fresh.store.run(
          `INSERT INTO events (at, type, node_id, subject_kind, subject_id, data)
           VALUES (?, 'job.review', 'node', 'job', 'with-event', ?)`,
          [at, JSON.stringify({ status })]
        );
      }
      await fresh.store.run(
        `INSERT INTO audit (id, at, actor, via, action, target, data)
         VALUES ('a2', 3, 'review-autopilot', 'daemon', 'review.transition', 'with-event', ?)`,
        [JSON.stringify({ status: 'blocked' })]
      );
      await fresh.store.run(
        "INSERT INTO job_personal_context VALUES ('with-event', '', 1)"
      );
      await migrate(fresh.store);
      await fresh.store.run(
        "INSERT INTO job_personal_context VALUES ('with-event', 'second', 2)"
      );
      const markers = await fresh.store.all(
        "SELECT person_id,first_seen FROM job_personal_context WHERE job_id='with-event' ORDER BY first_seen"
      );
      assert.deepEqual(
        markers.map(row => [row.person_id, Number(row.first_seen)]),
        [
          ['', 1],
          ['second', 2],
        ]
      );
      const rows = await fresh.store.all(
        'SELECT review_cutoff_at FROM jobs ORDER BY id'
      );
      assert.deepEqual(
        rows.map(row => Number(row.review_cutoff_at)),
        [2, 2, 4]
      );
    });

    it('commits a transaction and rolls back on error', async () => {
      await t.store.tx(async db => {
        await db.run(
          'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
          ['t', 'a', '1', 1]
        );
      });
      await assert.rejects(
        t.store.tx(async db => {
          await db.run(
            'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
            ['t', 'b', '2', 1]
          );
          throw new Error('abort');
        }),
        /abort/
      );
      const rows = await t.store.all(
        'SELECT key FROM kv WHERE namespace = ? ORDER BY key',
        ['t']
      );
      assert.deepEqual(
        rows.map(row => row.key),
        ['a']
      );
    });

    it('routes plain calls inside a transaction onto it and flattens nested transactions', async () => {
      await assert.rejects(
        t.store.tx(async () => {
          assert.equal(t.store.inTx(), true);
          await t.store.run(
            'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
            ['n', 'x', '1', 1]
          );
          await t.store.tx(async inner => {
            await inner.run(
              'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
              ['n', 'y', '1', 1]
            );
          });
          const seen = await t.store.get(
            'SELECT COUNT(*) AS n FROM kv WHERE namespace = ?',
            ['n']
          );
          assert.equal(seen?.n, 2);
          throw new Error('rollback');
        }),
        /rollback/
      );
      assert.equal(t.store.inTx(), false);
      const row = await t.store.get(
        'SELECT COUNT(*) AS n FROM kv WHERE namespace = ?',
        ['n']
      );
      assert.equal(row?.n, 0);
    });

    it('serializes concurrent transactions', async () => {
      await t.store.run(
        'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
        ['c', 'n', '0', 1]
      );
      const increment = () =>
        t.store.tx(
          async db => {
            const row = await db.get(
              `SELECT value FROM kv WHERE namespace = ? AND key = ?${driver === 'postgres' ? ' FOR UPDATE' : ''}`,
              ['c', 'n']
            );
            // Yields inside the transaction, so the others get to run against
            // it.
            await setImmediate();
            await db.run(
              'UPDATE kv SET value = ? WHERE namespace = ? AND key = ?',
              [String(Number(row?.value) + 1), 'c', 'n']
            );
          },
          { serializable: true }
        );
      await Promise.all(Array.from({ length: 10 }, increment));
      const row = await t.store.get(
        'SELECT value FROM kv WHERE namespace = ? AND key = ?',
        ['c', 'n']
      );
      assert.equal(row?.value, '10');
    });

    it('returns numbers for BIGINT columns and ids from RETURNING', async () => {
      const at = Date.UTC(2030, 0, 1);
      const inserted = await t.store.get(
        'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?) RETURNING id',
        [at, 'alert', 'n', '{"a":1}']
      );
      assert.equal(typeof inserted?.id, 'number');
      const row = await t.store.get(
        'SELECT at, COUNT(*) AS n FROM events WHERE id = ? GROUP BY at',
        [inserted?.id ?? 0]
      );
      assert.equal(row?.at, at);
      assert.equal(row?.n, 1);
    });

    it('reports a duplicate key as E_CONFLICT and drops NUL characters postgres cannot store', async () => {
      const insert =
        'INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)';
      await t.store.run(insert, ['ns', 'k', 'a\u0000b', 1]);
      await assert.rejects(t.store.run(insert, ['ns', 'k', 'c', 2]), {
        code: 'E_CONFLICT',
      });
      const row = await t.store.get(
        'SELECT value FROM kv WHERE namespace = ? AND key = ?',
        ['ns', 'k']
      );
      assert.equal(row?.value, driver === 'postgres' ? 'ab' : 'a\u0000b');
    });

    it("reads the database server's clock in epoch ms", async () => {
      const before = Date.now();
      const now = await readStoreTime(t.store);
      const after = Date.now();
      assert.ok(Number.isInteger(now));
      assert.ok(now >= before - 1_000 && now <= after + 1_000);
    });

    it('enforces foreign keys', async () => {
      await assert.rejects(
        t.store.run(
          'INSERT INTO replies (id, request_id, text, by, at) VALUES (?, ?, ?, ?, ?)',
          ['rp', 'r_none', 'x', 'y', 1]
        )
      );
    });
  });
}
