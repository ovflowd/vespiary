import { hash } from 'node:crypto';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { sendPush, subscription } from '#messaging/push/sender.mjs';
import { fromFlag, fromJson, num, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';
import { DELIVERY_KINDS } from '#web/lib/notification-defaults.mjs';

import { deliveryHistory, rememberDelivery } from './notification-history.mjs';

/** @import {ServiceDeps,KvService} from './types.d.ts' */
/** @import {Row} from '#store/types.d.ts' */
/** @import {Message,enrollBody} from '#messaging/push/sender.mjs' */
/** @import {z} from 'zod' */

/** @typedef {{id:string,label:string,createdAt:number,lastSentAt:number|null,broken:boolean}} Device */
/** @typedef {{id:string,last:number|null,seen:Set<string>,legacy:Set<string>}} Due */
/** @typedef {{complete:()=>Promise<boolean>}} Submission */
/** @typedef {{message:Message,keys:string[],leading:()=>Promise<boolean>,request?:typeof fetch}|{message:{kind:"test",more:false},keys:[],request?:never}} Batch */
/** @typedef {z.infer<typeof enrollBody> & {unread:string[]}} Enrollment */
/**
 * @typedef {{
 * publicKey:string,
 * enroll:(person:string, session:string, input:Enrollment)=>Promise<Device>,
 * start:(person:string, id:string, batch:Batch)=>Promise<Submission|undefined>,
 * list:(person:string)=>Promise<Device[]>,
 * check:(person:string,session:string,endpoint:string)=>Promise<{mine:boolean,id?:string,broken?:boolean}>,
 * remove:(person:string,id:string)=>Promise<Device>,
 * people:()=>Promise<string[]>,
 * clear:(person:string)=>Promise<void>,
 * due:(person:string)=>Promise<Due[]>,
 * acknowledge:(person:string,id:string,keys:string[])=>Promise<void>
 * }} PushDevices
 */
const defaultDelivery = {
  action: 'delivery',
  kinds: DELIVERY_KINDS,
  channels: [],
  start: 0,
  end: 0,
};

/** Public metadata only.
 * @param {Row} row - Device record
 * @returns {Device} Public browser metadata
 */
const summary = row => ({
  id: String(row.id),
  label: String(row.label),
  createdAt: Number(row.created_at),
  lastSentAt: num(row.last_sent_at),
  broken: fromFlag(row.broken),
});

/** Use the actual request URL for uniqueness, including default port normalization.
 * @param {string} endpoint - Validated vendor endpoint
 * @returns {string} Digest
 */
const digest = endpoint => hash('sha256', new URL(endpoint).href);

/** Retry at the next sweep or later, respecting HTTP dates and delay seconds.
 * @param {string|null} header - Retry-After
 * @param {number} failures - Previous consecutive failures
 * @param {number} now - Milliseconds
 * @returns {number} Earliest next attempt
 */
function retryAt(header, failures, now) {
  const wait =
    header && /^\d+$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header ?? '') - now;
  return now + Math.min(3600000, Math.max(wait || 0, 60000 * 2 ** failures));
}

/** @typedef {ServiceDeps & {kv:KvService}} DeviceDeps */

/** Lock the live session and its sign-in passkey through enrollment or transfer.
 * @param {ServiceDeps} deps - Current store
 * @param {string} person - Current person
 * @param {string} session - Session digest
 * @returns {Promise<string>} Passkey id
 */
async function credential({ store, clock }, person, session) {
  const row = await store.get(
    `SELECT c.id FROM web_sessions s
     JOIN webauthn_credentials c ON c.id = s.credential_id
     WHERE s.id_hash = ? AND c.person_id = ? AND s.expires_at > ?${forUpdate(store)}`,
    [session, person, clock.now()]
  );
  if (!row) {
    throw forbidden('Sign in again to manage browser notifications.');
  }
  return String(row.id);
}

/** Serialize the quota on the person. A concurrent enrollment by someone
 * else loses at the unique constraint without changing the existing row.
 * @param {DeviceDeps} deps - Installation and store
 * @param {string} person - Owner
 * @param {string} session - Current session hash
 * @param {Enrollment} input - Browser and backlog
 * @returns {Promise<Device>} Enrolled device
 */
function enroll(deps, person, session, { endpoint, keys, label, unread }) {
  const { store, clock, secrets, kv } = deps;
  return store.tx(async () => {
    const lock = forUpdate(store);
    await store.get(`SELECT id FROM people WHERE id = ?${lock}`, [person]);
    const passkey = await credential(deps, person, session);
    const fingerprint = digest(endpoint);
    const own = await store.all(
      `SELECT id, endpoint_digest FROM push_devices WHERE person_id = ?${lock}`,
      [person]
    );
    const existing = own.find(row => row.endpoint_digest === fingerprint);
    if (!existing && own.length >= 10) {
      throw conflict(
        'Remove a browser before adding another. The limit is ten.'
      );
    }
    const now = clock.now();
    const id = existing?.id ?? newId(ID_PREFIX.pushDevice, now);
    const sealed = secrets.sealToString(
      JSON.stringify({ endpoint, ...keys }),
      `push-device:${id}`
    );
    const row = await store.get(
      `INSERT INTO push_devices
         (id, person_id, credential_id, session_hash, label, endpoint_digest, sealed, sent, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint_digest) DO UPDATE SET
         credential_id = excluded.credential_id, session_hash = excluded.session_hash,
         label = excluded.label, sealed = excluded.sealed,
         broken = 0, failures = 0, retry_at = NULL
       WHERE push_devices.person_id = excluded.person_id AND push_devices.id = excluded.id
       RETURNING *`,
      [
        id,
        person,
        passkey,
        session,
        label,
        fingerprint,
        sealed,
        toJson([]),
        now,
      ]
    );
    if (!row) {
      throw conflict('This browser subscription is already in use.');
    }
    await rememberDelivery(store, id, unread, id);
    await kv.compareAndSet(
      'notification-delivery',
      `person:${person}`,
      undefined,
      defaultDelivery
    );
    return summary(row);
  });
}

/** Apply an outcome only to the same enrollment, even after re-enrollment.
 * @param {ServiceDeps} deps - Store and clock
 * @param {Row} row - Submitted device
 * @param {{keys:string[]}} batch - Newly delivered keys
 * @param {{status:number,retryAfter:string|null}} result - HTTP outcome
 */
async function finish({ store, clock }, row, { keys }, { status, retryAfter }) {
  const where = ' WHERE id=? AND sealed=?';
  const match = [row.id, row.sealed];
  const now = clock.now();
  if (status >= 200 && status < 300) {
    await store.tx(async () => {
      const updated = await store.get(
        `UPDATE push_devices SET last_sent_at=?, failures=0, retry_at=NULL${where} RETURNING id`,
        [now, ...match]
      );
      if (updated && keys.length) {
        const id = String(row.id);
        await rememberDelivery(store, id, keys, id);
      }
    });
  } else if (status === 404 || status === 410) {
    await store.run(`DELETE FROM push_devices${where}`, match);
  } else if ([400, 401, 403, 413].includes(status)) {
    await store.run(`UPDATE push_devices SET broken=1${where}`, match);
  } else {
    await store.run(
      `UPDATE push_devices SET retry_at=?,failures=failures+1${where}`,
      [retryAt(retryAfter, Number(row.failures), now), ...match]
    );
  }
}

/** Open a subscription, unless it was sealed with another master key.
 * @param {ServiceDeps['secrets']} secrets - Installation key
 * @param {Row} row - Device
 * @returns {z.infer<typeof subscription>|null} Endpoint and browser keys
 */
function unseal(secrets, { id, sealed }) {
  try {
    const text = secrets.openString(sealed, `push-device:${id}`).toString();
    return subscription.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Whether nothing can reach a device until its browser is enrolled again.
 * @param {ServiceDeps['secrets']} secrets - Installation key
 * @param {Row} row - Device
 * @returns {boolean} True when refused by its push service or unreadable
 */
const failed = (secrets, row) => fromFlag(row.broken) || !unseal(secrets, row);

/** Start the network request under the delivery lock, returning its promise
 * inside an object so no transaction waits for the response.
 * @param {ServiceDeps} deps - Installation and store
 * @param {string} person - Recipient
 * @param {string} id - Device
 * @param {Batch} batch - Submission
 * @returns {Promise<Submission|undefined>} Pending outcome when a request started
 */
async function start(deps, person, id, batch) {
  const { message, keys, request } = batch;
  const { store, secrets, clock, log } = deps;
  const row = await store.get(
    `SELECT * FROM push_devices WHERE person_id=? AND id=?${forUpdate(store)}`,
    [person, id]
  );
  const test = !('leading' in batch);
  if (!row) {
    if (test) {
      throw notFound('Browser not found.');
    }
    return;
  }
  if (!test) {
    if (Number(row.retry_at) > clock.now()) {
      return;
    }
    const seen = await deliveryHistory(store, id, fromJson(row.sent, []));
    const requested = new Set(keys);
    if (seen.some(key => requested.has(key))) {
      return;
    }
  }
  const sub = row.broken ? null : unseal(secrets, row);
  if (!sub) {
    if (test) {
      throw conflict('Turn on notifications in this browser again.');
    }
    return;
  }
  if (!test) {
    const active = await batch.leading();
    if (!active) {
      return;
    }
  }
  const host = new URL(sub.endpoint).hostname;
  const outcome = submit(secrets.vapid, sub, message, {
    now: clock.now(),
    request,
  });
  return {
    /** Record the result outside the submission transaction.
     * @returns {Promise<boolean>} Whether the push service took it */
    complete: async () => {
      const result = await outcome;
      log.info({ id, host, status: result.status }, 'Browser notification');
      await finish(deps, row, batch, result);
      return result.status >= 200 && result.status < 300;
    },
  };
}

/** Convert transport errors to a retry without retaining the error or URL.
 * @param {Parameters<typeof sendPush>} args - Validated request
 * @returns {ReturnType<typeof sendPush>} HTTP status or zero
 */
async function submit(...args) {
  try {
    return await sendPush(...args);
  } catch {
    return { status: 0, retryAfter: null };
  }
}

/** Recognize a browser and link it to its person's current session.
 * @param {ServiceDeps} deps - Installation and store
 * @param {string} person - Owner
 * @param {string} session - Current session
 * @param {string} endpoint - Browser endpoint
 * @returns {ReturnType<PushDevices['check']>} Whether it belongs to this
 * person, and only then which device it is and whether delivery failed
 */
function check(deps, person, session, endpoint) {
  const { store, secrets } = deps;
  return store.tx(async () => {
    const passkey = await credential(deps, person, session);
    const row = await store.get(
      'UPDATE push_devices SET session_hash=?,credential_id=? WHERE person_id=? AND endpoint_digest=? RETURNING *',
      [session, passkey, person, digest(endpoint)]
    );
    return row
      ? { mine: true, id: String(row.id), broken: failed(secrets, row) }
      : { mine: false };
  });
}

/** Find devices ready to submit and read their legacy and exact history.
 * @param {ServiceDeps} deps - Current installation
 * @param {string} person - Recipient
 * @returns {Promise<Due[]>} Due devices and history
 */
async function due({ store, clock }, person) {
  const rows = await store.all(
    'SELECT id,last_sent_at,sent FROM push_devices WHERE person_id=? AND broken=0 AND (retry_at IS NULL OR retry_at<=?)',
    [person, clock.now()]
  );
  return Promise.all(
    rows.map(async row => {
      const id = String(row.id);
      const legacy = /** @type {string[]} */ (fromJson(row.sent, []));
      const seen = await deliveryHistory(store, id, legacy);
      return {
        id,
        last: num(row.last_sent_at),
        seen: new Set(seen),
        legacy: new Set(legacy),
      };
    })
  );
}

/**
 * Preserve group acknowledgements while their legacy markers can still
 * be associated with the occurrences in the inbox.
 * @param {ServiceDeps} deps - Current installation
 * @param {string} person - Current owner
 * @param {string} id - Device
 * @param {string[]} keys - Occurrences inherited from legacy history
 */
async function acknowledge({ store }, person, id, keys) {
  await store.tx(async () => {
    const row = await store.get(
      `SELECT id FROM push_devices WHERE person_id=? AND id=?${forUpdate(store)}`,
      [person, id]
    );
    if (row) {
      await rememberDelivery(store, id, keys, id);
    }
  });
}

/** Keep subscription secrets inside the service.
 * @param {ServiceDeps} base - Installation and store
 * @param {KvService} kv - Delivery preferences
 * @returns {PushDevices} Browser device operations
 */
export function createPushDevices(base, kv) {
  const deps = { ...base, kv };
  const { store, secrets } = base;
  return {
    publicKey: secrets.vapid.publicKey,
    enroll: enroll.bind(null, deps),
    start: start.bind(null, deps),
    /** @param {string} person - Owner
     * @returns {Promise<Device[]>} Public devices */
    async list(person) {
      const rows = await store.all(
        'SELECT * FROM push_devices WHERE person_id=? ORDER BY id',
        [person]
      );
      return rows.map(row => ({
        ...summary(row),
        broken: failed(secrets, row),
      }));
    },
    check: check.bind(null, deps),
    /** @param {string} person - Owner
     * @param {string} id - Device
     * @returns {Promise<Device>} Removed metadata
     */
    async remove(person, id) {
      const row = await store.get(
        'DELETE FROM push_devices WHERE person_id=? AND id=? RETURNING *',
        [person, id]
      );
      if (!row) {
        throw notFound('Browser not found.');
      }
      return summary(row);
    },
    /** List only people with subscriptions.
     * @returns {Promise<string[]>} Recipient ids
     */
    async people() {
      const rows = await store.all(
        'SELECT DISTINCT person_id FROM push_devices'
      );
      return rows.map(row => row.person_id);
    },
    /** @param {string} person - Former member */
    async clear(person) {
      await store.run('DELETE FROM push_devices WHERE person_id=?', [person]);
    },
    due: due.bind(null, base),
    acknowledge: acknowledge.bind(null, base),
  };
}
