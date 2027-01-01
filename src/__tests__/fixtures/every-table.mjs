import { createECDH, hash } from 'node:crypto';

import { testSession } from '#api/auth/__tests__/session-case.mjs';
import { memoryCommand } from '#api/routes/memories.mjs';
import { TABLES } from '#store/copy-tables.mjs';

import { privateChat } from './private-chat.mjs';
import { seedScale } from './scale.mjs';
import { addOwner, createProject } from './services.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/**
 * Inserts one row.
 *
 * @param {Store} store - The store
 * @param {string} table - The table
 * @param {Record<string, any>} row - Its columns
 * @returns {Promise<void>}
 */
const insert = async (store, table, row) => {
  const names = Object.keys(row);

  await store.run(
    `INSERT INTO ${table} (${names.map(name => `"${name}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`,
    Object.values(row)
  );
};

/**
 * What the services write: people, passkeys, secrets, tokens, notes, a private
 * chat and a browser that takes notifications.
 *
 * @param {TestServices} t - Services on a SQLite store
 * @returns {Promise<{ projectId: string, personId: string, jobId: string }>}
 * What the other rows refer to
 */
const throughServices = async t => {
  const { services: s, store } = t;
  const project = await createProject(s);
  await addOwner(t, 'pe_owner');
  await s.privateText.claim({ keyCreated: false });
  const person = await s.people.create({
    name: 'Renée Ünal',
    roles: ['approver'],
  });
  const owner = await s.people.get('pe_owner');
  await s.accounts.create({
    provider: 'codex',
    label: 'short',
    authKind: 'api_key',
    secret: 'k-very-secret',
  });
  await s.secrets.create({ kind: 'generic', label: 'x', value: 'plain é 😀' });
  await s.tokens.create({ label: 'box', role: 'node' });
  const job = await s.queue.enqueue(
    { project: project.name, title: 'Seeded', prompt: 'A prompt é 😀' },
    { by: 'cli', personId: owner.id }
  );
  await privateChat(s, owner, 'private é 😀');
  const { sessionId } = await testSession(s, {
    personId: owner.id,
    credentialId: 'laptop',
    userLabel: 'Laptop',
  });
  await s.pushDevices.enroll(owner.id, hash('sha256', sessionId), {
    endpoint: 'https://fcm.googleapis.com/wp/private',
    label: 'desk',
    unread: ['a'],
    keys: {
      auth: Buffer.alloc(16).toString('base64url'),
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
    },
  });
  await s.kv.set('outbox', 'sealed-entry', { text: 'é' }, { encrypt: true });
  const auth = /** @type {const} */ ({
    actor: owner.name,
    via: 'web',
    role: 'admin',
    personId: owner.id,
  });
  const note = await memoryCommand(s, auth, {
    action: 'create',
    scope: 'person',
    title: 'One',
    body: 'first text',
  });
  const noteId = 'ids' in note ? note.ids[0] : '';
  await memoryCommand(s, auth, {
    action: 'update',
    id: noteId,
    title: 'One',
    body: 'second text',
  });
  await store.run('INSERT INTO memory_jobs (job_id, memory_id) VALUES (?, ?)', [
    job.id,
    noteId,
  ]);
  await insert(store, 'job_personal_context', {
    job_id: job.id,
    person_id: person.id,
    first_seen: 1,
  });

  return { projectId: project.id, personId: owner.id, jobId: job.id };
};

/**
 * Rows of the tables that no short service call fills, shaped as the app
 * writes them.
 *
 * @param {{ projectId: string, personId: string, jobId: string }} ids - What
 * they refer to
 * @returns {Record<string, Record<string, any>[]>} Rows by table
 */
const rowsOf = ({ projectId, personId, jobId }) => ({
  access_groups: [
    {
      id: 'ag_1',
      name: 'Reviewers',
      permissions: '["jobs.read"]',
      created_at: 1,
      updated_at: 2,
    },
  ],
  approval_messages: [
    {
      approval_id: 'ap_0100000000000000000000',
      channel_id: 'wa',
      message_id: 'm1',
    },
  ],
  // The triggers number it and repeat it in the installation history.
  audit: [
    {
      id: 'au_1',
      at: 1,
      actor: `person:${personId}`,
      via: 'web',
      action: 'account.create',
      target: 'a1',
      data: '{"label":"é"}',
    },
  ],
  board: [
    { id: 1, text: 'Plan é 😀', updated_at: 1, updated_by: 'orchestrator' },
  ],
  check_history: [
    {
      project_id: projectId,
      item: 'main',
      run: '1',
      test: 'a test',
      kind: 'node',
      name: 'a test',
      folder: '.',
      node: 'n1',
      branch: 'main',
      event: 'push',
      landed: 0,
      at: 1,
      duration_ms: 12,
      result: 'failed',
    },
  ],
  ci_repair_steps: [
    {
      id: 's1',
      repair: 'r1',
      project_id: projectId,
      branch: 'main',
      workflow_id: 9_007_199_254_000,
      job: 'test',
      opened_at: 1,
      run_id: 15_000_000_000,
      attempt: 1,
    },
  ],
  ci_results: [
    {
      project_id: projectId,
      sha: 'a'.repeat(40),
      source: 'github',
      result: 'success',
    },
  ],
  ci_steps: [
    {
      id: 'c1',
      project_id: projectId,
      branch: 'main',
      workflow_id: 5,
      workflow: 'ci',
      job: 'test',
      config: '{}',
      notice: 'broke',
      cause: 'tests',
      sha: 'b'.repeat(40),
      url: 'https://example.invalid/run/1',
      run_id: 1,
      attempt: 1,
      opened_at: 1,
    },
  ],
  ci_watch: [
    {
      project_id: projectId,
      target: 'main',
      revision: 'r',
      due: 1,
      snapshot: '{"a":1}',
    },
  ],
  events: [
    {
      at: 1,
      type: 'job.updated',
      node_id: 'n1',
      subject_kind: 'job',
      subject_id: jobId,
      data: '{"b":1,"a":"é","big":9007199254740991}',
    },
    { at: 2, type: 'queue.changed', node_id: 'n1', data: '{}' },
  ],
  file_remotes: [
    {
      id: 'fr_1',
      kind: 'sftp',
      name: 'nas',
      host: 'nas.local',
      port: 22,
      username: 'u',
      auth: 'key',
      secret_ref: 'secret:x',
      host_key: '{"type":"ssh-ed25519"}',
      labels: '["a"]',
      created_at: 1,
      updated_at: 1,
    },
  ],
  git_accounts: [
    {
      id: 'ga_1',
      label: 'github',
      host: 'github.com',
      host_type: 'github',
      method: 'token',
      secret_ref: 'secret:x',
      connection: '{"ok":true}',
      emails: '["a@example.invalid"]',
      created_at: 1,
      updated_at: 1,
    },
  ],
  git_links: [
    {
      id: 'gl_1',
      person_id: personId,
      host: 'github.com',
      host_type: 'github',
      host_account_id: '583231',
      server: 'https://api.github.com',
      login: 'octocat',
      linked_at: 1,
    },
  ],
  git_mappings: [
    { project_id: projectId, account_id: 'ga_1', tools: 1, updated_at: 1 },
  ],
  git_profiles: [
    {
      id: 'gp_1',
      name: 'me',
      user_name: 'Me',
      user_email: 'me@example.invalid',
      signing: 'none',
      hosts: '["github.com"]',
      created_at: 1,
      updated_at: 1,
    },
  ],
  integration_cache: [
    {
      integration_id: 'i',
      cache_key: 'k',
      body: '{"a":[1,2,{"b":null}]}',
      fetched_at: 1,
    },
  ],
  issue_deliveries: [{ key: 'd1', created_at: 1, pending: 1 }],
  job_comments: [
    {
      id: 'jc_1',
      job_id: jobId,
      author: 'me',
      text: 'a comment',
      created_at: 1,
    },
  ],
  job_memory_history: [
    { sample_id: 's1', profile: 'p', at: 1, peak: 6_000_000_000 },
  ],
  job_results: [{ job_id: jobId, text: 'done é 😀', at: 1 }],
  job_waits: [{ job_id: jobId, kind: 'approval', ref: 'ap1', created_at: 1 }],
  leases: [{ name: 'leader', holder: 'n1', epoch: 7, expires_at: 1 }],
  legacy_review_series: [{ series_id: 'rs', project_id: projectId }],
  link_codes: [
    { code: 'ABCD1234', person_id: personId, expires_at: 1, own: 1 },
  ],
  nodes: [
    {
      id: 'n1',
      name: 'main',
      role: 'standalone',
      labels: '["gpu"]',
      version: '0.3.0',
      started_at: 1,
      last_seen_at: 2,
      stats: '{"load":0.5}',
      capabilities: '["agents"]',
    },
  ],
  registration_invites: [
    { code_hash: 'h1', label: 'phone', expires_at: 1, person_id: personId },
  ],
  review_extensions: [{ job_id: jobId, rounds: 2 }],
  review_followups: [
    {
      id: 'rf_1',
      project_id: projectId,
      work_id: jobId,
      review_id: jobId,
      head: 'c'.repeat(40),
      source_digest: 'sd',
      fingerprint: 'fp',
      finding:
        '{"class":"bug","severity":"minor","title":"A finding é","location":{"file":"a.mjs","line":1}}',
      reason: 'later',
      private_context: 0,
      seen_at: 1,
      works: '[]',
      created_at: 1,
    },
  ],
  review_followup_aliases: [
    {
      project_id: projectId,
      source_digest: 'sd',
      fingerprint: 'fp2',
      followup_id: 'rf_1',
    },
  ],
  runner_messages: [
    { id: 'rm_1', pool_id: 'rp', from_ref: 'a', text: 'hi', created_at: 1 },
  ],
  runner_pools: [
    {
      id: 'rp',
      node_id: 'n1',
      kind: 'claude',
      name: 'pool',
      desired: 'stopped',
      instances: 1,
      options: '{"a":1}',
      created_at: 1,
      updated_at: 1,
    },
  ],
  runner_slots: [
    { pool_id: 'rp', n: 0, desired: 'stopped', status: '{"up":false}' },
  ],
  samples: [
    {
      id: 'sm_1',
      subject_kind: 'node',
      subject_id: 'n1',
      node_id: 'n1',
      at: 1,
      cpu_pct: 12.345_678_901,
      rss_bytes: 8_000_000_000,
      disk_bytes: 5_000_000_000_000,
      data: '{"b":1,"a":2}',
    },
  ],
  source_writes: [
    {
      id: 'sw_1',
      project_id: projectId,
      remote_id: 'fr_1',
      job_id: jobId,
      node_id: 'n1',
      state: 'pending',
      base_commit: 'd'.repeat(40),
      head_commit: 'e'.repeat(40),
      target: '{"path":"a"}',
      changes: '[{"path":"a","status":"M"}]',
      skipped: '[]',
      conflicts: '[]',
      created_at: 1,
      updated_at: 1,
    },
  ],
  setup_state: [{ id: 1, completed: 1, wizard_skipped: '["a"]' }],
  standing_approvals: [
    {
      id: 'sa_1',
      owner_id: personId,
      kind: 'landing',
      projects: '[]',
      max_rounds: 3,
      expires_at: 4_000_000_000_000,
    },
  ],
  token_sources: [
    {
      token_id: 't_seeded',
      address: '203.0.113.7',
      client: 'curl é 😀',
      first_seen: 1,
      last_seen: 2,
      requests: 3_000_000_000,
    },
  ],
  token_activity: [
    { token_id: 't_seeded', hour: 3_600_000, kind: 'read', requests: 3 },
  ],
  token_holds: [
    {
      token_id: 't_seeded',
      address: '203.0.113.7',
      line: 'backups',
      rule: 'new-address new-token',
      client: 'curl é 😀',
      tried: 'Download a backup with all data',
      at: 2,
    },
  ],
  token_marks: [{ token_id: 't_seeded', reason: 'address', at: 2 }],
  tunnel_sessions: [
    {
      id: 'ts_1',
      hub_id: 'n1',
      node_id: 'n2',
      connected_at: 1,
      first_connection: 1,
      remote_kind: 'lan',
      version: '0.3.0',
    },
  ],
  usage: [
    {
      id: 'u_1',
      job_id: jobId,
      node_id: 'n1',
      provider: 'claude',
      model: 'opus',
      role: 'swarm',
      input_tokens: 3_000_000_000,
      cost_usd: 0.012_345,
      at: 1,
      task_id: 't_1',
    },
  ],
  task_goals: [
    {
      id: 'go_1',
      project_id: projectId,
      title: 'a goal é 😀',
      stage: 'open',
      writers: '["p1"]',
      started_by: 'cli',
      started_at: 2,
      created_by: 'test',
      created_at: 1,
      updated_at: 1,
    },
  ],
  tasks: [
    {
      id: 't_1',
      goal_id: 'go_1',
      needs: '["t_0"]',
      vouched: 'digest',
      issue_seen: 'https://example.org/issues/1',
      project_id: projectId,
      title: 'a task é 😀',
      rank: 1,
      issue: '{"number":1}',
      issue_url: 'https://example.com/issues/1',
      job_id: jobId,
      writers: '["p1"]',
      created_by: 'test',
      created_at: 1,
      updated_at: 1,
    },
  ],
  web_chat_reads: [{ person_id: personId, read_id: 1, updated_at: 1 }],
  boards: [
    {
      id: 'bd_1',
      name: 'a board é 😀',
      owner_id: 'cli',
      projects: `["${projectId}"]`,
      filter: '{"q":"é"}',
      columns: '[{"id":"bc_1","name":"To do","states":[]}]',
      created_at: 1,
      updated_at: 1,
    },
  ],
  board_cards: [{ board_id: 'bd_1', task_id: 't_1', column_id: 'bc_1' }],
});

/**
 * Fills every table of a migrated SQLite store with real data shapes.
 *
 * @param {TestServices} t - Services on a SQLite store
 * @param {{ series?: number }} [size] - How much history
 * @returns {Promise<string[]>} The tables that stayed empty
 */
export const fillEveryTable = async (t, { series = 4 } = {}) => {
  const { store } = t;
  const ids = await throughServices(t);
  await seedScale(store, {
    projectId: ids.projectId,
    series,
    queued: 1,
    pending: 2,
    decided: 2,
  });
  const rows = rowsOf(ids);

  for (const { name } of TABLES) {
    for (const row of rows[name] ?? []) {
      await insert(store, name, row);
    }
  }

  // Numbers above the newest row, which retention leaves behind.
  await store.run('DELETE FROM events WHERE id = (SELECT MAX(id) FROM events)');

  /** @type {string[]} */
  const empty = [];
  for (const { name } of TABLES) {
    const row = await store.get(`SELECT 1 AS found FROM ${name} LIMIT 1`);
    if (!row) {
      empty.push(name);
    }
  }

  return empty;
};
