/**
 * A backup brings back what was taken away after it was made, and what has
 * been done since. A restore ends what somebody can sign in with, keeps rights
 * as they are now, and holds what could run a second time for a person.
 */
import { basename, join } from 'node:path';

import { KV } from '#api/auth/oauth/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { unapprove } from '#git/queue/entry-approvals.mjs';
import { asColumn, fromJson, toJson } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';
import { KV_NAMESPACE as UPDATES } from '#updates/constants.mjs';

import {
  CATALOG_DECISIONS,
  CATALOG_NAMESPACE,
  FORWARDS,
  RESTORED,
} from './constants.mjs';
import { keepGitLinks } from './git-links.mjs';
import { holdCleanUps, holdRequests, pauseReviews } from './restore-loops.mjs';
import { readRunning } from './restore-running.mjs';
import { readSettings } from './restore-settings.mjs';
import { runningJobs } from './store-move.mjs';

/** @import { Queryable, Row, Store } from '#store/types.d.ts' */
/**
 * @import {
 *   AccessEnded,
 *   CurrentState,
 *   Rights,
 *   RightsKept,
 *   WorkHeld,
 * } from './restore-types.d.ts'
 */

/**
 * The rights in a database, to keep over a restore.
 *
 * @param {Queryable} db - The database in use now
 * @returns {Promise<Rights>} People, passkeys, groups, linked Git accounts and
 * stored credentials
 */
export const readRights = async db => {
  const people = await db.all('SELECT * FROM people');
  const passkeys = await db.all('SELECT * FROM webauthn_credentials');
  const groups = await db.all('SELECT * FROM access_groups');
  const secrets = await db.all('SELECT * FROM secrets');
  const links = await db.all('SELECT * FROM git_links');

  return { people, passkeys, groups, secrets, links };
};

/**
 * What a restore keeps of the database in use. One that nobody has used yet,
 * with no person and no job, has no settings to keep.
 *
 * @param {Queryable} db - The database in use now
 * @returns {Promise<CurrentState>} Its rights, settings and what runs
 */
export const readCurrent = async db => {
  const rights = await readRights(db);
  const settings = await readSettings(db);
  const job = await db.get('SELECT 1 AS found FROM jobs LIMIT 1');
  const running = await runningJobs(db);
  const run = await readRunning(db);
  const people = await db.all('SELECT * FROM people');

  const hasJob = Boolean(job);

  return {
    ...rights,
    ...run,
    settings,
    hasJob,
    inUse: rights.people.length > 0 || rights.secrets.length > 0 || hasJob,
    running,
    owners: people.filter(row => fromJson(row.roles, []).includes('owner')),
  };
};

/**
 * Makes sure the owners are in the restored database, so that they keep their
 * passkeys also where the backup is from somewhere else.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {Row[]} owners - The owners before the restore
 * @returns {Promise<void>}
 */
export const keepOwners = async (db, owners) => {
  for (const owner of owners) {
    const there = await db.get('SELECT 1 AS found FROM people WHERE id = ?', [
      owner.id,
    ]);

    if (there) {
      continue;
    }

    // Somebody else of the same name in the backup keeps no rights anyway.
    await db.run('UPDATE people SET name = name || ? WHERE name = ?', [
      ' (from backup)',
      owner.name,
    ]);
    const names = Object.keys(owner);
    await db.run(
      `INSERT INTO people (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      names.map(name => asColumn(owner[name]))
    );
  }
};

/**
 * A SQLite key may be NULL, and a row without one is out of reach of what ends
 * rights by key. Vespiary writes none, so such a backup was edited.
 *
 * @param {Store} db - The restored database
 * @returns {Promise<void>}
 */
export const assertKeys = async db => {
  if (db.driver !== 'sqlite') {
    return;
  }

  const keys = await db.all(
    `SELECT m.name AS "table", p.name AS "column" FROM sqlite_master m, pragma_table_info(m.name) p
     WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND p.pk > 0`
  );

  for (const { table, column } of keys) {
    const row = await db.get(
      `SELECT 1 AS found FROM "${table}" WHERE "${column}" IS NULL LIMIT 1`
    );

    if (row) {
      throw invalid(
        `this is not a backup of Vespiary: a row of ${table} has no ${column}`
      );
    }
  }
};

/**
 * The paths of uploads are read and deleted as they are stored, so each stays
 * in the folder of the uploads, whatever the backup says.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {string} dir - Where this node keeps uploads
 * @returns {Promise<void>}
 */
export const confineUploads = async (db, dir) => {
  const rows = await db.all('SELECT id, path FROM web_chat_uploads');

  for (const { id, path } of rows) {
    const name = basename(String(path));

    if (['', '.', '..'].includes(name) || name.includes('\0')) {
      await db.run('DELETE FROM web_chat_uploads WHERE id = ?', [id]);
    } else if (join(dir, name) !== path) {
      await db.run('UPDATE web_chat_uploads SET path = ? WHERE id = ?', [
        join(dir, name),
        id,
      ]);
    }
  }
};

/**
 * Ends every sign-in, token and offer of access that the database holds.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @returns {Promise<AccessEnded>} How much ended
 */
export const endAccess = async db => {
  const sessions = await db.run('DELETE FROM web_sessions');
  // Anything but 1 counts as not revoked, so also what only a backup that was
  // edited holds.
  const tokens = await db.run(
    'UPDATE api_tokens SET revoked = 1 WHERE revoked <> 1'
  );
  await db.run('DELETE FROM push_devices');
  await db.run('DELETE FROM kv WHERE namespace IN (?, ?, ?, ?, ?, ?, ?)', [
    KV.codes,
    KV.refresh,
    KV.requests,
    KV.narrowedCodes,
    KV.narrowedRefresh,
    KV.narrowedRequests,
    // The keys with which this node reaches others, to carry their tokens.
    FORWARDS,
  ]);
  await db.run('DELETE FROM link_codes');
  await db.run('DELETE FROM registration_invites');
  await db.run(
    'UPDATE setup_state SET setup_code_hash = NULL, setup_code_expires_at = NULL'
  );

  return { sessions: sessions.changes, tokens: tokens.changes };
};

/**
 * The approvals that what is installed from the catalog stands on: they were
 * used, and without them it would be gone.
 *
 * @param {Queryable} db - The restored database
 * @returns {Promise<string[]>} Their ids
 */
const installedBy = async db => {
  const row = await db.get(
    "SELECT value FROM kv WHERE namespace = ? AND key = 'catalog'",
    [CATALOG_NAMESPACE]
  );
  const { servers = {}, skills = {} } = fromJson(row?.value, {});

  return [...Object.values(servers), ...Object.values(skills)].flatMap(
    ({ approvalId }) => (approvalId ? [approvalId] : [])
  );
};

/**
 * Expires every open approval and every yes that nothing has used: it may have
 * been used, or taken back, since the backup.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
const expireApprovals = async (db, now) => {
  const installed = await installedBy(db);
  const others = installed.length ? `AND id NOT IN ${sqlList(installed)}` : '';
  // A yes that was spent has a lease of its own.
  const { changes } = await db.run(
    `UPDATE approvals SET state = 'expired', decided_at = COALESCE(decided_at, ?), decision_key = NULL,
       decision_woken_at = COALESCE(decision_woken_at, ?)
     WHERE state = 'pending' OR (state = 'approved' ${others}
       AND NOT EXISTS (SELECT 1 FROM leases WHERE name = 'approval-use:' || approvals.id))`,
    [now, now, ...installed]
  );

  return changes;
};

/**
 * Parks every job that would run by itself, as a person parks one.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
const parkJobs = async (db, now) => {
  const rows = await db.all(
    "SELECT id, state, metadata FROM jobs WHERE state IN ('queued', 'leased', 'running', 'parked')"
  );
  let parked = 0;

  for (const { id, state, metadata: stored } of rows) {
    const metadata = fromJson(stored, {});

    // Vespiary resumes some of its own parks. One for an approval ends with it.
    if (
      state === 'parked' &&
      ['held', 'approval', undefined].includes(metadata.parkReason)
    ) {
      continue;
    }

    await db.run(
      `UPDATE jobs SET state = 'parked', metadata = ?, lease_token = NULL, lease_expires_at = NULL, pid = NULL,
         available_at = NULL, updated_at = ? WHERE id = ?`,
      [toJson({ ...metadata, parkReason: 'held' }), now, id]
    );
    parked += 1;
  }

  return parked;
};

/**
 * A queue entry without its approvals. One that was landing may be on the
 * branch, which only a look at the branch tells.
 *
 * @param {any} entry - The entry
 * @returns {any} The entry held
 */
const holdEntry = entry => {
  const held = { ...entry };
  unapprove(held);
  delete held.accepted;
  delete held.ready;

  if (held.state === 'approved') {
    held.state = 'needs decision';
  } else if (held.state === 'landing') {
    held.state = 'unknown: verify';
  }

  return held;
};

/**
 * Pauses every merge queue and takes back what it may land on.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
const holdQueues = async (db, now) => {
  const rows = await db.all('SELECT key, value FROM kv WHERE namespace = ?', [
    QUEUE_NAMESPACE,
  ]);

  for (const { key, value } of rows) {
    const { grant: _grant, stoppedItself: _own, ...lane } = fromJson(value, {});
    const held = {
      ...lane,
      paused: true,
      pauseReason: RESTORED,
      entries: (lane.entries ?? []).map(holdEntry),
    };
    await db.run(
      'UPDATE kv SET value = ?, updated_at = ? WHERE namespace = ? AND key = ?',
      [toJson(held), now, QUEUE_NAMESPACE, key]
    );
  }

  return rows.length;
};

/**
 * Stops every runner pool: one removed since the backup is back with its
 * credentials, and would take work again.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
const stopPools = async (db, now) => {
  const { changes } = await db.run(
    "UPDATE runner_pools SET desired = 'stopped', updated_at = ? WHERE desired <> 'stopped'",
    [now]
  );

  return changes;
};

/**
 * Cancels the update of a cluster that was under way: it may have ended, or
 * been cancelled, since the backup.
 *
 * @param {Queryable} db - The restored database
 * @param {number} now - The time
 * @returns {Promise<number>} How many
 */
const cancelRollout = async (db, now) => {
  const row = await db.get(
    "SELECT value FROM kv WHERE namespace = ? AND key = 'rollout'",
    [UPDATES]
  );
  const plan = fromJson(row?.value, null);

  if (!['running', 'paused', 'cancelling'].includes(plan?.status)) {
    return 0;
  }

  await db.run(
    "UPDATE kv SET value = ?, updated_at = ? WHERE namespace = ? AND key = 'rollout'",
    [toJson({ ...plan, status: 'cancelled' }), now, UPDATES]
  );

  return 1;
};

/**
 * Holds for a person what the database would otherwise do by itself, or let a
 * program do on a yes of then.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {number} now - The time
 * @returns {Promise<WorkHeld>} How much waits
 */
export const holdWork = async (db, now) => {
  const standing = await db.run(
    'UPDATE standing_approvals SET revoked_at = ? WHERE revoked_at IS NULL',
    [now]
  );
  const approvals = await expireApprovals(db, now);
  const jobs = await parkJobs(db, now);
  const queues = await holdQueues(db, now);
  const pools = await stopPools(db, now);
  const rollouts = await cancelRollout(db, now);
  const reviews = await pauseReviews(db, now);
  const requests = await holdRequests(db, now);
  await holdCleanUps(db, now);
  await db.run(
    "UPDATE source_writes SET state = 'denied', error = ?, updated_at = ? WHERE state IN ('pending', 'applying')",
    [RESTORED, now]
  );
  // A tool allowed once for a job, and an upgrade that waits to be applied.
  await db.run('DELETE FROM kv WHERE namespace = ?', [CATALOG_DECISIONS]);
  await db.run("DELETE FROM kv WHERE namespace = ? AND key LIKE 'request:%'", [
    UPDATES,
  ]);
  // A leader's lease of then would block the next one. An approval spent once
  // stays spent.
  await db.run(
    "UPDATE leases SET expires_at = 0 WHERE name NOT LIKE 'approval-use:%'"
  );

  return {
    approvals,
    standing: standing.changes,
    jobs,
    queues,
    pools,
    rollouts,
    reviews,
    requests,
  };
};

/**
 * A JSON column of one database as text for another.
 *
 * @param {unknown} value - The column
 * @returns {string | null} The text
 */
const asText = value => {
  const parsed = fromJson(value, null);

  return parsed === null ? null : toJson(parsed);
};

/**
 * @param {Queryable} db - The restored database
 * @param {Row} key - A passkey as another database holds it
 * @returns {Promise<void>}
 */
const addPasskey = async (db, key) => {
  await db.run(
    `INSERT INTO webauthn_credentials (id, user_label, public_key, counter, transports, aaguid, created_at, last_used_at, person_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      key.id,
      key.user_label,
      key.public_key,
      key.counter,
      asText(key.transports) ?? '[]',
      key.aaguid,
      key.created_at,
      key.last_used_at,
      key.person_id,
    ]
  );
};

/**
 * Takes every passkey as the database in use holds it: a removed one stays
 * removed, a new one still signs in, and no key is the one of the backup.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} now - The passkeys before the restore
 * @param {Row[]} people - The restored people
 * @returns {Promise<string[]>} The labels of those that stay removed
 */
const keepPasskeys = async (db, now, people) => {
  const current = new Set(now.map(row => row.id));
  const restored = await db.all(
    'SELECT id, user_label FROM webauthn_credentials'
  );
  const known = new Set(people.map(row => row.id));
  await db.run('DELETE FROM webauthn_credentials');

  for (const key of now) {
    if (key.person_id === null || known.has(key.person_id)) {
      await addPasskey(db, key);
    }
  }

  return restored
    .filter(row => !current.has(row.id))
    .map(row => String(row.user_label));
};

/**
 * Gives each person the rights they have now, and none to who was removed.
 * All rights are taken first, so no row keeps any by an id of its own kind.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} now - The people before the restore
 * @param {Row[]} people - The restored people
 * @returns {Promise<string[]>} The names of those removed since
 */
const keepPeople = async (db, now, people) => {
  const current = new Set(now.map(row => row.id));
  await db.run(
    "UPDATE people SET roles = '[]', identities = '{}', identity_proofs = '{}', permissions = NULL, member_of = NULL"
  );

  for (const held of now) {
    await db.run(
      'UPDATE people SET roles = ?, identities = ?, identity_proofs = ?, permissions = ?, member_of = ? WHERE id = ?',
      [
        asText(held.roles) ?? '[]',
        asText(held.identities) ?? '{}',
        asText(held.identity_proofs) ?? '{}',
        asText(held.permissions),
        asText(held.member_of),
        held.id,
      ]
    );
  }

  return people
    .filter(person => !current.has(person.id))
    .map(person => String(person.name));
};

/**
 * Gives each group what it may do now.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} now - The groups before the restore
 * @returns {Promise<void>}
 */
const keepGroups = async (db, now) => {
  // A group made since may be one that somebody is in now. One whose name an
  // older group has stays away, and gives nothing.
  for (const group of now) {
    await db.run(
      `INSERT INTO access_groups (id, name, permissions, created_at, updated_at)
       VALUES (?, ?, '[]', ?, ?) ON CONFLICT DO NOTHING`,
      [group.id, group.name, group.created_at, group.updated_at]
    );
  }

  await db.run("UPDATE access_groups SET permissions = '[]'");

  for (const { id, permissions } of now) {
    await db.run('UPDATE access_groups SET permissions = ? WHERE id = ?', [
      asText(permissions) ?? '[]',
      id,
    ]);
  }
};

/**
 * Gives everybody the rights they have now: a passkey or a person removed
 * since the backup stays removed, a role taken away stays away, and a passkey
 * registered since still signs in.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {Rights} now - The rights before the restore
 * @returns {Promise<RightsKept | null>} What stays removed, or null when the
 * two databases have nobody in common, as on a new installation
 */
export const keepRights = async (db, now) => {
  const ids = new Set(now.people.map(row => row.id));
  const keys = new Set(now.passkeys.map(row => row.id));
  const people = await db.all('SELECT id, name FROM people');
  const passkeys = await db.all('SELECT id FROM webauthn_credentials');
  const shared =
    people.some(row => ids.has(row.id)) ||
    passkeys.some(row => keys.has(row.id));

  if (!shared && people.length + passkeys.length > 0) {
    return null;
  }

  const removedKeys = await keepPasskeys(db, now.passkeys, people);
  const removed = await keepPeople(db, now.people, people);
  await keepGroups(db, now.groups);
  await keepGitLinks(db, now.links, people);

  return { people: removed, passkeys: removedKeys };
};
