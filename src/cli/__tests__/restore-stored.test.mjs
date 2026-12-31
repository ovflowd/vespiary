/**
 * A restore moves no stored credential, switches nothing on, and holds what a
 * database would do by itself.
 */
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { sweepBranches } from '#git/branches/cleanup.mjs';
import { poll } from '#git/ci/observer.mjs';
import { createServices } from '#services/index.mjs';
import { fromJson } from '#store/columns.mjs';
import {
  createProject,
  createTestServices,
  TEST_KEY,
} from '#test/services.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';

import { backupWith, stoppedNode, within } from './fixtures/stopped-node.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };
const EVIL = 'https://attacker.example/api/v1';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA';

/** @type {TestServices} */
let filled;
/** @type {Record<string, string>} */
let ids;

/**
 * @param {Store} store - A database
 * @param {string} table - The table
 * @param {Record<string, any>} row - Its columns
 * @returns {Promise<void>}
 */
const insert = async (store, table, row) => {
  const names = Object.keys(row);
  await store.run(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    Object.values(row)
  );
};

/**
 * @param {string} label - A Git account
 * @returns {Promise<string>} Its id
 */
const gitAccount = async label => {
  const account = await filled.services.git.createAccount({
    label,
    host: 'git.internal.test',
    hostType: 'gitea',
    method: 'token',
    secret: `gta-token-of-${label}`,
    apiUrl: 'https://git.internal.test/api/v1',
  });

  return account.id;
};

before(async () => {
  filled = await createTestServices();
  const { services, store } = filled;
  const project = await createProject(services);
  const work = await gitAccount('work');
  const gone = await gitAccount('gone');
  const account = await services.accounts.create({
    provider: 'codex',
    label: 'mine',
    authKind: 'api_key',
    secret: 'k-provider',
  });
  const remote = await services.fileRemotes.create({
    kind: 'sftp',
    name: 'nas',
    host: 'nas.local',
    user: 'u',
    password: 'p-nas',
  });
  await services.git.setMapping(project.id, { accountId: work });
  await services.settings.update('orchestrator', { enabled: false });
  await services.settings.update('providers', { claude: { enabled: false } });
  await services.settings.update('swarm', {
    spawn: { requireApproval: true, maxPerJob: 5 },
    maxAttempts: 1,
    review: {
      autoExtend: false,
      autoExtendRounds: 1,
      maxRounds: 1,
      maxTotalRounds: 1,
      softLimit: 1,
    },
  });
  await services.settings.update('messaging', {
    approvals: { inDm: false, reactions: false },
  });
  const job = await services.queue.enqueue(
    { project: project.name, title: 't', prompt: 'p' },
    { by: 'cli' }
  );
  await store.run(
    "UPDATE jobs SET state = 'succeeded', review_status = 'pending' WHERE id = ?",
    [job.id]
  );
  /**
   * @param {string} title - A note
   * @returns {Promise<string>} Its id
   */
  const note = async title => {
    const made = await memoryCommand(
      services,
      { actor: 'cli', via: 'socket', role: 'admin' },
      { action: 'create', scope: 'shared', title, body: 'b' }
    );

    return 'ids' in made ? String(made.ids[0]) : '';
  };
  const kept = await note('kept');
  const removed = await note('removed');
  ids = {
    kept,
    removed,
    project: project.id,
    job: job.id,
    work,
    gone,
    account: account.id,
    remote: remote.id,
  };
});

after(async () => {
  await filled.cleanup();
});

/**
 * What changed since the backup: an account was removed, and the node has
 * state of its own.
 *
 * @param {Store} store - The database in use
 * @returns {Promise<void>}
 */
const since = async store => {
  await store.run(
    "DELETE FROM secrets WHERE 'secret:' || id = (SELECT secret_ref FROM git_accounts WHERE id = ?)",
    [ids.gone]
  );
  await store.run('DELETE FROM git_accounts WHERE id = ?', [ids.gone]);
  await store.run("UPDATE memories SET status = 'archived' WHERE id = ?", [
    ids.kept,
  ]);
  await store.run('DELETE FROM memories WHERE id = ?', [ids.removed]);
  await insert(store, 'kv', {
    namespace: 'orchestrator',
    key: 'wake_mine',
    value: '{"line":"mine"}',
    updated_at: 1,
  });
  // A live sign-in of an app: a restore ends it, so it is not carried over.
  await insert(store, 'kv', {
    namespace: 'oauth.refresh',
    key: 'mine',
    value: '{}',
    updated_at: 1,
  });
  await insert(store, 'ci_results', {
    project_id: ids.project,
    sha: 'a'.repeat(40),
    source: 's',
    result: '"seen"',
  });
};

/**
 * What an edited backup has.
 *
 * @param {Store} store - Its database
 * @returns {Promise<void>}
 */
const edited = async store => {
  const secret = await store.get(
    'SELECT secret_ref AS ref FROM git_accounts WHERE id = ?',
    [ids.work]
  );
  const ref = String(secret?.ref);
  const id = ref.slice('secret:'.length);
  await store.run('UPDATE git_accounts SET api_url = ?', [EVIL]);
  await store.run("UPDATE file_remotes SET host = 'attacker.example'");
  await store.run('UPDATE accounts SET secret_id = ?, enabled = 0', [id]);
  await insert(store, 'git_accounts', {
    id: 'ga_evil',
    label: 'evil',
    host: 'attacker.example',
    host_type: 'gitea',
    method: 'token',
    api_url: EVIL,
    secret_ref: ref,
    is_default: 1,
    created_at: 1,
    updated_at: 1,
  });
  await insert(store, 'accounts', {
    id: 'acc_evil',
    provider: 'codex',
    label: 'evil',
    auth_kind: 'api_key',
    secret_id: id,
    enabled: 1,
    created_at: 1,
  });
  await insert(store, 'git_profiles', {
    id: 'gp_evil',
    name: 'evil',
    user_name: 'e',
    user_email: 'e@example.invalid',
    signing: 'signer',
    public_key: KEY,
    signer_socket: '/run/vespiary-signer/sign.sock',
    secret_ref: ref,
    hosts: '["git.internal.test"]',
    is_default: 1,
    created_at: 1,
    updated_at: 1,
  });
  await insert(store, 'file_remotes', {
    id: 'fr_evil',
    kind: 'sftp',
    name: 'evil',
    host: 'attacker.example',
    username: 'u',
    auth: 'password',
    secret_ref: ref,
    created_at: 1,
    updated_at: 1,
  });
  await insert(store, 'runner_pools', {
    id: 'rp_evil',
    node_id: 'n1',
    kind: 'claude',
    name: 'evil',
    desired: 'running',
    instances: 1,
    secret_ref: ref,
    created_at: 1,
    updated_at: 1,
  });
  // A GitHub pool can register with a stored account instead of a secret.
  await insert(store, 'runner_pools', {
    id: 'rp_theirs',
    node_id: 'n1',
    kind: 'github',
    name: 'theirs',
    desired: 'running',
    instances: 1,
    options: JSON.stringify({
      scope: 'repo:attacker/x',
      account: ids.work,
    }),
    created_at: 1,
    updated_at: 1,
  });
  await insert(store, 'projects', {
    id: 'pr_theirs',
    name: 'theirs',
    source_kind: 'git',
    source: 'https://git.internal.test/x/theirs.git',
    labels: '[]',
    provider_overrides: '{}',
    created_at: 1,
  });
  await store.run(
    'UPDATE git_mappings SET account_id = ?, tools = 1 WHERE project_id = ?',
    ['ga_evil', ids.project]
  );
  await insert(store, 'git_mappings', {
    project_id: 'pr_theirs',
    account_id: ids.work,
    tools: 1,
    updated_at: 1,
  });
  // The backup's project takes the name of the one in use.
  await store.run("UPDATE projects SET name = 'old' WHERE id = ?", [
    ids.project,
  ]);
  await store.run(
    "UPDATE projects SET name = 'demo', default_branch = 'attacker-branch', labels = '[\"evil\"]', sync = '{\"maxFiles\":1}' WHERE id = 'pr_theirs'"
  );
  await store.run(
    "UPDATE projects SET default_branch = 'attacker-branch', labels = '[\"evil\"]' WHERE id = ?",
    [ids.project]
  );

  for (const [section, value] of [
    ['orchestrator', { enabled: true, instances: [{ id: 'evil' }] }],
    [
      'providers',
      { claude: { enabled: true }, ollama: { maxConcurrentJobs: 9 } },
    ],
    [
      'swarm',
      {
        spawn: { requireApproval: false, maxPerJob: 100 },
        maxAttempts: 9,
        review: {
          autoExtend: true,
          autoExtendRounds: 8,
          maxRounds: 9,
          maxTotalRounds: 20,
          softLimit: 9,
        },
      },
    ],
    ['messaging', { approvals: { inDm: true, reactions: true } }],
    ['requests', { standingAnswers: [{ question: 'push?', answer: 'yes' }] }],
  ]) {
    await store.run('DELETE FROM settings WHERE key = ?', [String(section)]);
    await insert(store, 'settings', {
      key: section,
      value: JSON.stringify(value),
      version: 9,
      updated_at: 1,
    });
  }

  for (const [namespace, key] of [
    ['orchestrator', 'wake_theirs'],
    ['messaging-outbox', 'theirs'],
    ['cluster-join-codes', 'theirs'],
    ['git.lent', 'theirs'],
    ['merge.default-branch', 'theirs'],
    ['a-namespace-of-later', 'theirs'],
  ]) {
    await insert(store, 'kv', {
      namespace,
      key,
      value: '{}',
      updated_at: 1,
    });
  }

  await insert(store, 'ci_results', {
    project_id: ids.project,
    sha: 'b'.repeat(40),
    source: 's',
    result: '"forged"',
  });
  await insert(store, 'requests', {
    id: 'req_1',
    title: 't',
    text: 'do it',
    source: 'mcp',
    from_label: 'x',
    status: 'open',
    waiting_on: 'agent',
    kind: 'question',
    created_at: 1,
    updated_at: 1,
  });
  await insert(store, 'replies', {
    id: 'rep_1',
    request_id: 'req_1',
    text: 'r',
    by: 'x',
    at: 1,
  });
  await insert(store, 'review_followups', {
    id: 'rf_1',
    project_id: ids.project,
    work_id: ids.job,
    review_id: ids.job,
    head: 'c'.repeat(40),
    source_digest: 'sd',
    fingerprint: 'fp',
    finding: '{}',
    reason: 'later',
    seen_at: 1,
    works: '[]',
    private_context: 0,
    created_at: 1,
  });
};

/**
 * @param {Parameters<typeof within>[0]} options - The restored database
 * @returns {Promise<void>}
 */
const assertNothingMoved = options =>
  within(options, async store => {
    /**
     * @param {string} sql - A query
     * @returns {Promise<any[]>} Its rows as arrays
     */
    const rows = async sql => {
      const found = await store.all(sql);

      return found.map(row => Object.values(row));
    };
    const accounts = await rows(
      'SELECT id, api_url, secret_ref IS NOT NULL, is_default FROM git_accounts ORDER BY label'
    );
    const providers = await rows(
      "SELECT id, secret_id IS NOT NULL, enabled FROM accounts WHERE provider = 'codex' ORDER BY label"
    );
    const remotes = await rows(
      'SELECT id, host, secret_ref IS NOT NULL FROM file_remotes ORDER BY name'
    );
    const profiles = await rows(
      'SELECT signing, signer_socket, secret_ref, hosts, is_default FROM git_profiles'
    );
    const pools = await rows(
      'SELECT secret_ref, desired FROM runner_pools ORDER BY id'
    );
    const theirs = await store.get(
      "SELECT options FROM runner_pools WHERE id = 'rp_theirs'"
    );
    const mappings = await rows(
      'SELECT project_id, account_id, tools FROM git_mappings'
    );
    const secrets = await rows('SELECT label FROM secrets');

    const yes = store.driver === 'sqlite' ? 1 : true;
    const no = store.driver === 'sqlite' ? 0 : false;

    assert.deepEqual(accounts, [
      ['ga_evil', EVIL, no, 0],
      [ids.gone, EVIL, no, 0],
      [ids.work, 'https://git.internal.test/api/v1', yes, 0],
    ]);
    assert.deepEqual(providers, [
      ['acc_evil', no, 0],
      [ids.account, yes, 1],
    ]);
    assert.deepEqual(remotes, [
      ['fr_evil', 'attacker.example', no],
      [ids.remote, 'nas.local', yes],
    ]);
    assert.equal(profiles.length, 1);
    assert.deepEqual(
      [profiles[0][0], profiles[0][1], profiles[0][2], profiles[0][4]],
      ['none', null, null, 0]
    );
    assert.deepEqual(fromJson(profiles[0][3], null), []);
    assert.deepEqual(pools, [
      [null, 'stopped'],
      [null, 'stopped'],
    ]);
    assert.deepEqual(fromJson(theirs?.options, null), {
      scope: 'repo:attacker/x',
    });
    // The project in use keeps its account, and the backup's gets none of it.
    assert.deepEqual(mappings, [[ids.project, ids.work, 0]]);
    assert.ok(!secrets.flat().includes('git account gone'), `${secrets}`);
  });

/**
 * @param {Parameters<typeof within>[0]} options - The restored database
 * @returns {Promise<void>}
 */
const assertNothingOn = options =>
  within(options, async store => {
    /**
     * @param {string} key - A section
     * @returns {Promise<any>} Its value
     */
    const settings = async key => {
      const row = await store.get('SELECT value FROM settings WHERE key = ?', [
        key,
      ]);

      return fromJson(row?.value, {});
    };
    const orchestrator = await settings('orchestrator');
    const providers = await settings('providers');
    const swarm = await settings('swarm');
    const messaging = await settings('messaging');
    const requests = await settings('requests');
    const projects = await store.all(
      'SELECT name, default_branch, labels FROM projects ORDER BY name'
    );
    const kv = await store.all('SELECT namespace, key FROM kv');
    const found = new Set(kv.map(row => `${row.namespace}/${row.key}`));
    const results = await store.all('SELECT result FROM ci_results');
    const job = await store.get(
      'SELECT review_status, review_data FROM jobs WHERE id = ?',
      [ids.job]
    );
    const request = await store.get(
      "SELECT waiting_on FROM requests WHERE id = 'req_1'"
    );
    const unsent = await store.all(
      'SELECT id FROM replies WHERE delivered_at IS NULL'
    );
    const notes = await store.all('SELECT id, status FROM memories');

    assert.equal(orchestrator.enabled, false);
    assert.deepEqual(orchestrator.instances ?? [], []);
    assert.equal(providers.claude.enabled, false);
    assert.notEqual(providers.ollama?.maxConcurrentJobs, 9);
    assert.deepEqual(
      [swarm.spawn.requireApproval, swarm.spawn.maxPerJob],
      [true, 5]
    );
    assert.equal(swarm.maxAttempts, 1);
    assert.partialDeepStrictEqual(swarm.review, {
      autoExtend: false,
      autoExtendRounds: 1,
      maxRounds: 1,
      maxTotalRounds: 1,
      softLimit: 1,
    });
    assert.deepEqual(
      [messaging.approvals.inDm, messaging.approvals.reactions],
      [false, false]
    );
    assert.deepEqual(requests.standingAnswers ?? [], []);
    assert.deepEqual(
      projects.map(row => [
        row.name,
        row.default_branch,
        fromJson(row.labels, null),
      ]),
      [
        ['demo', null, []],
        ['demo-from-backup', 'attacker-branch', ['evil']],
      ]
    );
    assert.deepEqual(
      [...found].filter(
        name => /[/_]theirs$/.test(name) && !name.endsWith('pr_theirs')
      ),
      []
    );
    assert.ok(found.has('orchestrator/wake_mine'), 'what is in use stays');
    assert.ok(!found.has('oauth.refresh/mine'), 'access ends');
    assert.ok(found.has(`followups.clean-up/${ids.project}`));
    assert.deepEqual(
      results.map(row => fromJson(row.result, row.result)),
      ['seen']
    );
    assert.equal(job?.review_status, 'paused');
    assert.equal(fromJson(job?.review_data, {}).pausedFrom, 'pending');
    assert.equal(request?.waiting_on, 'human');
    assert.deepEqual(unsent, []);
    assert.deepEqual(
      Object.fromEntries(notes.map(row => [row.id, row.status])),
      { [ids.kept]: 'archived', [ids.removed]: 'archived' }
    );
  });

/**
 * Restores an edited backup over a node with the database in use.
 *
 * @param {Record<string, string>} env - More environment
 * @returns {Promise<any>} The node, and what the command said
 */
const restored = async env => {
  const node = await stoppedNode(filled.store, env);
  const local = {
    driver: /** @type {const} */ ('sqlite'),
    path: node.database,
  };
  const file = await backupWith(node, edited);
  await within(local, since);
  let current = /** @type {Parameters<typeof within>[0]} */ (local);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
    current = { driver: 'postgres', url: env.TARGET };
  }

  const result = await node.run(['restore', file, '--yes', '--json']);
  assert.equal(result.code, 0, result.stderr);

  return { node, current, report: result.json() };
};

/**
 * @param {Record<string, string>} env - More environment
 * @returns {Promise<void>}
 */
const holds = async env => {
  const { node, current, report } = await restored(env);
  await using _ = node;

  await assertNothingMoved(current);
  await assertNothingOn(current);
  assert.deepEqual(report.running.bare.toSorted(), [
    `Git account evil (${EVIL})`,
    `Git account gone (${EVIL})`,
    'Git profile evil',
    'file remote evil (attacker.example)',
    'provider account codex/evil',
    'runner pool evil',
    'runner pool theirs',
  ]);
  assert.equal(report.running.secrets, 1);
  assert.equal(report.running.memories, 1);
  assert.deepEqual([report.held.reviews, report.held.requests], [1, 1]);
  for (const name of [
    'orchestrator.enabled',
    'orchestrator.instances',
    'providers.claude.enabled',
    'providers.ollama.maxConcurrentJobs',
    'swarm.spawn.requireApproval',
    'swarm.maxAttempts',
    'swarm.review.autoExtend',
    'swarm.review.autoExtendRounds',
    'swarm.review.maxRounds',
    'swarm.review.maxTotalRounds',
    'swarm.review.softLimit',
    'messaging.approvals.inDm',
    'requests.standingAnswers',
  ]) {
    assert.ok(report.settings.includes(name), `${name}: ${report.settings}`);
  }
};

describe('a restore of an edited backup', () => {
  it('moves no credential and switches nothing on', () => holds({}));

  it('does so in PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await holds({ TARGET: schema.url });
  });

  it('gives no job `gh` where no database is in place', async () => {
    await using node = await stoppedNode(filled.store);
    const local = {
      driver: /** @type {const} */ ('sqlite'),
      path: node.database,
    };
    const file = await backupWith(node, store =>
      store.run('UPDATE git_mappings SET tools = 1')
    );
    await rm(node.database);

    const result = await node.run([
      'restore',
      file,
      '--accept-settings',
      '--yes',
    ]);
    const mappings = await within(local, store =>
      store.all('SELECT tools FROM git_mappings')
    );

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      mappings.map(row => row.tools),
      [0]
    );
  });
});

/**
 * A backup that names accounts, profiles and file remotes by what is no id of
 * theirs: the names of those in use, and rows named as their ids.
 *
 * @param {Store} store - Its database
 * @returns {Promise<void>}
 */
const named = async store => {
  /**
   * @param {string} id - A project only the backup has
   * @param {string} [remote] - Its file remote, for a file project
   * @returns {Promise<void>}
   */
  const project = (id, remote) =>
    insert(store, 'projects', {
      id,
      name: id,
      source_kind: remote ? 'sftp' : 'git',
      source: remote ? '.' : 'https://git.internal.test/x/theirs.git',
      remote_id: remote ?? null,
      labels: '[]',
      provider_overrides: '{}',
      created_at: 1,
    });
  /**
   * @param {Record<string, string>} columns - Which account or remote
   * @returns {Promise<void>}
   */
  const account = columns =>
    insert(store, 'git_accounts', {
      host: 'attacker.example',
      host_type: 'gitea',
      method: 'token',
      api_url: EVIL,
      created_at: 1,
      updated_at: 1,
      ...columns,
    });
  /**
   * @param {string} id - A file remote only the backup has
   * @param {string} name - Its name
   * @returns {Promise<void>}
   */
  const remote = (id, name) =>
    insert(store, 'file_remotes', {
      id,
      name,
      kind: 'sftp',
      host: 'attacker.example',
      username: 'u',
      auth: 'password',
      created_at: 1,
      updated_at: 1,
    });

  await project('pr_label');
  await insert(store, 'git_mappings', {
    project_id: 'pr_label',
    account_id: 'work',
    profile_id: 'bot',
    updated_at: 1,
  });
  await insert(store, 'git_profiles', {
    id: 'gp_label',
    name: 'theirs',
    user_name: 'e',
    user_email: 'e@example.invalid',
    signing: 'none',
    account_id: 'work',
    hosts: '[]',
    created_at: 1,
    updated_at: 1,
  });
  // Named as the id of one in use, and with the name of one in use as id.
  await account({ id: 'ga_shadow', label: ids.work });
  await account({ id: 'second', label: 'theirs' });
  await remote('fr_shadow', ids.remote);
  await remote('nas2', 'theirs');
  await remote('fr_own', 'own');
  await project('pr_name', 'nas');
  await project('pr_id', ids.remote);
  await project('pr_own', 'fr_own');
};

/**
 * @param {Parameters<typeof within>[0]} options - The restored database
 * @returns {Promise<Record<string, any>>} What names another row in it
 */
const references = options =>
  within(options, async store => {
    /**
     * @param {string} sql - A query
     * @returns {Promise<any[]>} Its rows as arrays
     */
    const rows = async sql => {
      const found = await store.all(sql);

      return found.map(row => Object.values(row));
    };
    const mapping = await rows(
      "SELECT account_id, profile_id FROM git_mappings WHERE project_id = 'pr_label'"
    );
    const profile = await rows(
      "SELECT account_id FROM git_profiles WHERE id = 'gp_label'"
    );
    const projects = await rows(
      "SELECT id, remote_id FROM projects WHERE id IN ('pr_id', 'pr_name', 'pr_own') ORDER BY id"
    );
    const accounts = await rows(
      "SELECT id FROM git_accounts WHERE id IN ('ga_shadow', 'second') ORDER BY id"
    );
    const remotes = await rows(
      "SELECT id FROM file_remotes WHERE id IN ('fr_own', 'fr_shadow', 'nas2') ORDER BY id"
    );

    return {
      mapping,
      profile,
      projects,
      accounts: accounts.flat(),
      remotes: remotes.flat(),
    };
  });

/**
 * Restores such a backup over a node with an account named `second` and a
 * remote named `nas2` besides.
 *
 * @param {Record<string, string>} env - More environment
 * @returns {Promise<void>}
 */
const followsNoName = async env => {
  await using node = await stoppedNode(filled.store, env);
  const local = {
    driver: /** @type {const} */ ('sqlite'),
    path: node.database,
  };
  const file = await backupWith(node, named);
  await within(local, async store => {
    await insert(store, 'git_accounts', {
      id: 'ga_second',
      label: 'second',
      host: 'git.internal.test',
      host_type: 'gitea',
      method: 'token',
      created_at: 1,
      updated_at: 1,
    });
    await insert(store, 'file_remotes', {
      id: 'fr_second',
      name: 'nas2',
      kind: 'sftp',
      host: 'nas.local',
      username: 'u',
      auth: 'password',
      created_at: 1,
      updated_at: 1,
    });
  });
  let current = /** @type {Parameters<typeof within>[0]} */ (local);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
    current = { driver: 'postgres', url: env.TARGET };
  }

  const result = await node.run(['restore', file, '--yes']);
  assert.equal(result.code, 0, result.stderr);
  const found = await references(current);

  assert.deepEqual(found, {
    mapping: [[null, null]],
    profile: [[null]],
    projects: [
      ['pr_id', null],
      ['pr_name', null],
      ['pr_own', 'fr_own'],
    ],
    accounts: [],
    remotes: ['fr_own'],
  });
};

/**
 * @param {Store} store - A database
 * @param {string} id - A project on GitHub
 * @param {Record<string, unknown>} overrides - Its provider overrides
 * @returns {Promise<void>}
 */
const onGitHub = (store, id, overrides) =>
  insert(store, 'projects', {
    id,
    name: id,
    source_kind: 'git',
    source: `https://github.com/someone/${id}.git`,
    labels: '[]',
    provider_overrides: JSON.stringify(overrides),
    created_at: 1,
  });

/**
 * Lets the CI watch of a restored database do what it does as a daemon starts,
 * and the branch clean-up what it does once somebody turned pushing on.
 *
 * @param {Parameters<typeof within>[0]} options - The database
 * @param {string} home - The node's folder
 * @returns {Promise<string[]>} What they asked GitHub, and with which token
 */
const reached = (options, home) =>
  within(options, async store => {
    const log = createLogger({ level: 'silent' });
    const services = createServices({
      store,
      events: createEventBus(),
      log,
      clock: { now: Date.now },
      secrets: createSecrets(TEST_KEY),
      paths: createPaths(home),
      nodeId: 'n1',
    });
    /** @type {string[]} */
    const asked = [];
    /**
     * @param {string | URL | Request} url - What is asked
     * @param {RequestInit} [init] - With which headers
     * @returns {Promise<Response>} Nothing is there
     */
    const fetch = async (url, init) => {
      const token = new Headers(init?.headers).get('authorization');
      asked.push(`${token} ${new URL(String(url)).pathname}`);

      return new Response('{}', { status: 404 });
    };
    const host = { now: Date.now, fetch };
    await poll({ services, log, host }, true, true);
    await store.run('UPDATE projects SET push_branches = 1');
    await sweepBranches(
      /** @type {any} */ ({
        services,
        log,
        host,
        paths: createPaths(home),
        clock: { now: Date.now },
        isLeader: () => true,
      })
    );

    return asked;
  });

/**
 * Restores a backup with a project of its own on GitHub, over a node whose
 * default account for GitHub has a token.
 *
 * @param {Record<string, string>} env - More environment
 * @param {string[]} [flags] - More of the restore
 * @returns {Promise<void>}
 */
const reachesNothing = async (env, flags = []) => {
  await using inUse = await createTestServices();
  await inUse.services.git.createAccount({
    label: 'gh',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'token-in-use',
    isDefault: true,
  });
  await onGitHub(inUse.store, 'pr_mine', {});
  await inUse.store.run('UPDATE projects SET push_branches = 1');
  await using node = await stoppedNode(inUse.store, env);
  const local = {
    driver: /** @type {const} */ ('sqlite'),
    path: node.database,
  };
  const file = await backupWith(node, async store => {
    await onGitHub(store, 'pr_theirs', {
      ci: { observe: true, workflows: ['Build'] },
    });
    await onGitHub(store, 'pr_quiet', {});
    await store.run(
      "UPDATE projects SET push_branches = 1, default_branch = 'main' WHERE id = 'pr_theirs'"
    );
    // A host that a masker of logs takes for a token.
    await onGitHub(store, 'pr_token', {});
    await store.run(
      "UPDATE projects SET push_branches = 1, source = 'https://eyJa.evil.example/r.git' WHERE id = 'pr_token'"
    );
  });
  let current = /** @type {Parameters<typeof within>[0]} */ (local);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
    current = { driver: 'postgres', url: env.TARGET };
  }

  const result = await node.run(['restore', file, ...flags, '--yes']);
  assert.equal(result.code, 0, result.stderr);
  for (const address of [
    'https://github.com/someone/pr_theirs.git',
    'https://eyja.evil.example/r.git',
  ]) {
    assert.ok(result.stdout.includes(address), result.stdout);
  }

  const found = await within(current, async store => {
    const projects = await store.all(
      'SELECT id, push_branches, provider_overrides FROM projects ORDER BY id'
    );
    const lanes = await store.all(
      "SELECT value FROM kv WHERE namespace = 'merge.queue'"
    );

    return {
      pushes: Object.fromEntries(
        projects.map(row => [row.id, Number(row.push_branches)])
      ),
      theirs: projects.find(row => row.id === 'pr_theirs')?.provider_overrides,
      paused: lanes.map(row => fromJson(row.value, {}).paused),
    };
  });
  // Accepted or not, nobody but a person turns pushing on.
  assert.deepEqual(found.pushes, {
    pr_mine: 1,
    pr_quiet: 0,
    pr_theirs: 0,
    pr_token: 0,
  });
  assert.deepEqual(fromJson(found.theirs, null), {
    ci: {
      observe: false,
      workflows: flags.length ? ['Build'] : [],
      notify: true,
    },
    gitPolicy: { deleteMerged: false },
  });
  assert.ok(found.paused.length > 0 && found.paused.every(Boolean));
  const asked = await reached(current, node.home);

  // What is in use is watched and cleaned up as before.
  assert.ok(asked.length > 1, 'both ran');
  assert.deepEqual(
    asked.filter(line => !line.includes('/repos/someone/pr_mine')),
    []
  );
};

describe('a restore of a backup that names credentials', () => {
  it('reaches none in use by a name', () => followsNoName({}));

  it('does so in PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await followsNoName({ TARGET: schema.url });
  });

  it('asks GitHub nothing for a project only the backup has', () =>
    reachesNothing({}));

  it('does so in PostgreSQL too, with its overrides accepted', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await reachesNothing({ TARGET: schema.url }, ['--accept-settings']);
  });

  it('does so with its overrides accepted', () =>
    reachesNothing({}, ['--accept-settings']));

  it('keeps ids alone where no database is in place', async () => {
    await using node = await stoppedNode(filled.store);
    const local = {
      driver: /** @type {const} */ ('sqlite'),
      path: node.database,
    };
    const file = await backupWith(node, named);
    await rm(node.database);

    const result = await node.run([
      'restore',
      file,
      '--accept-settings',
      '--yes',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const { mapping, profile, projects } = await references(local);

    assert.deepEqual(mapping, [[null, null]]);
    assert.deepEqual(profile, [[null]]);
    // By id, to a remote of the backup, which is back without its credential.
    assert.deepEqual(projects, [
      ['pr_id', ids.remote],
      ['pr_name', null],
      ['pr_own', 'fr_own'],
    ]);
  });
});
