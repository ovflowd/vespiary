import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { HOUR_MS } from '#core/constants.mjs';
import { fromFlag, num, toFlag } from '#store/columns.mjs';

import {
  KNOWN_ADDRESS_MS,
  TOKEN_ACTIVITY_MS,
  TOKEN_SOURCES_MAX,
} from './token-guard-constants.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */
/**
 * @import {
 *   ActivityCount,
 *   NewAddress,
 *   SourceSeen,
 *   TokenHold,
 *   TokenUse,
 * } from './token-models.d.ts'
 */

// `subjectOf` of a stored token.
export const SUBJECT = `CASE
  WHEN scope LIKE '${OAUTH_SCOPE_PREFIX}%'
    THEN scope || ' ' || COALESCE(person_id, owner_id, '')
  WHEN role = 'orchestrator' AND scope IS NOT NULL THEN scope
  ELSE id END`;

/** The subjects that still have a token. */
const LIVE_SUBJECTS = `SELECT ${SUBJECT} FROM api_tokens`;

/**
 * Who the guard takes a caller for: what it asks as, which outlives the tokens
 * that replace each other. A client that signed in asks under one scope for
 * everybody who approves it, and each of them is told only of their own use.
 *
 * @param {Partial<Pick<Auth, 'principal' | 'tokenId' | 'personId' |
 * 'ownerId'>>} auth - The token's caller
 * @returns {string} The subject
 */
export const subjectOf = ({ principal, tokenId, personId, ownerId }) => {
  const known = String(principal ?? tokenId);

  return known.startsWith(OAUTH_SCOPE_PREFIX)
    ? `${known} ${personId ?? ownerId ?? ''}`
    : known;
};

const SAVE_SOURCE = `INSERT INTO token_sources
  (token_id, address, client, relayed, first_seen, last_seen, requests)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (token_id, address) DO UPDATE SET
    client = excluded.client,
    relayed = excluded.relayed,
    last_seen = CASE WHEN excluded.last_seen > token_sources.last_seen
      THEN excluded.last_seen ELSE token_sources.last_seen END,
    requests = token_sources.requests + excluded.requests`;

// An address not yet a day old goes before a known one, or a caller who changes
// address again and again would make the owner's own script new. The newest
// young one keeps a place, or none could grow old enough to be known. Then the
// least recently seen goes first. An address a person allowed never goes.
const DROP_SOURCES = `DELETE FROM token_sources
  WHERE token_id = ? AND allowed_by IS NULL AND address NOT IN (
    SELECT address FROM token_sources
    WHERE token_id = ? AND allowed_by IS NULL
    ORDER BY CASE
        WHEN address = (
          SELECT address FROM token_sources
          WHERE token_id = ? AND allowed_by IS NULL AND first_seen > ?
          ORDER BY last_seen DESC, address LIMIT 1) THEN 0
        WHEN first_seen <= ? THEN 1
        ELSE 2 END,
      last_seen DESC, address
    LIMIT ?)`;

const SAVE_ACTIVITY = `INSERT INTO token_activity (token_id, hour, kind, requests)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (token_id, hour, kind) DO UPDATE SET
    requests = token_activity.requests + excluded.requests`;

/**
 * Adds what was seen since the last time, inside a transaction. Rows go in one
 * order, so two members of a cluster never wait for each other.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ sources: SourceSeen[], activity: ActivityCount[] }} seen - What was
 * seen
 * @returns {Promise<NewAddress[]>} The addresses a token was not seen at
 * before, of those whose news a person wants
 */
export const saveSeen = async ({ store, clock }, { sources, activity }) => {
  const ordered = sources.toSorted(
    (a, b) =>
      a.subject.localeCompare(b.subject) || a.address.localeCompare(b.address)
  );
  /** @type {NewAddress[]} */
  const found = [];

  for (const source of ordered) {
    if (source.news) {
      const known = await store.get(
        'SELECT 1 FROM token_sources WHERE token_id = ? AND address = ?',
        [source.subject, source.address]
      );

      if (!known) {
        const { subject, address, client, news } = source;

        found.push({
          ...news,
          subject,
          address,
          client,
          at: source.firstSeen,
        });
      }
    }

    await store.run(SAVE_SOURCE, [
      source.subject,
      source.address,
      source.client,
      toFlag(source.relayed),
      source.firstSeen,
      source.lastSeen,
      source.count,
    ]);
  }

  const young = clock.now() - KNOWN_ADDRESS_MS;

  for (const subject of new Set(ordered.map(source => source.subject))) {
    await store.run(DROP_SOURCES, [
      subject,
      subject,
      subject,
      young,
      young,
      TOKEN_SOURCES_MAX,
    ]);
  }

  const counted = activity.toSorted(
    (a, b) =>
      a.subject.localeCompare(b.subject) ||
      a.hour - b.hour ||
      a.kind.localeCompare(b.kind)
  );

  for (const { subject, hour, kind, count } of counted) {
    await store.run(SAVE_ACTIVITY, [subject, hour, kind, count]);
  }

  return found;
};

/**
 * What the rules need of a token and of one of its addresses, in one read.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ tokenId: string, subject: string, address: string }} of - The token,
 * what it is known as and the address
 * @returns {Promise<{ born: number | null, firstSeen: number | null,
 * allowed: boolean, allowedAt: number | null }>} When the token, or the one it
 * goes on from, was first there, and what is known of the address
 */
export const addressRecord = async (
  { store },
  { tokenId, subject, address }
) => {
  const row = await store.get(
    `SELECT t.created_at, s.first_seen, s.allowed_by, s.allowed_at,
            (SELECT MIN(first_seen) FROM token_sources WHERE token_id = ?) AS since,
            (SELECT at FROM token_marks
              WHERE token_id = ? AND reason = 'signed-in') AS signed_in
       FROM api_tokens t
       LEFT JOIN token_sources s ON s.token_id = ? AND s.address = ?
      WHERE t.id = ?`,
    [subject, subject, subject, address, tokenId]
  );
  // A sign-in with no note was approved before this was noted: it is not new.
  const created = subject.startsWith(OAUTH_SCOPE_PREFIX)
    ? (num(row?.signed_in) ?? 0)
    : num(row?.created_at);
  const since = num(row?.since);

  return {
    born:
      created === null || since === null ? created : Math.min(created, since),
    firstSeen: num(row?.first_seen),
    allowed: Boolean(row?.allowed_by),
    allowedAt: num(row?.allowed_at),
  };
};

/**
 * @param {Row} row - A `token_sources` row
 * @returns {TokenUse['sources'][number]} One address the token was used from
 */
const toSource = row => ({
  address: row.address,
  client: row.client,
  firstSeen: Number(row.first_seen),
  lastSeen: Number(row.last_seen),
  count: Number(row.requests),
  ...(fromFlag(row.relayed) && { relayed: true }),
  ...(row.allowed_by && { allowedBy: row.allowed_by }),
});

/** @returns {TokenUse} A token nothing is known of */
const unused = () => ({
  sources: [],
  held: [],
  activity: { read: 0, change: 0, sensitive: 0, refused: 0, wouldHold: 0 },
});

/**
 * Where every token was used from, what it did lately and what was refused of
 * it, in three reads however many there are, besides the holds.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {(TokenHold & { subject: string })[]} held - What was refused
 * @returns {Promise<Map<string, TokenUse>>} By token id; none for one that was
 * not seen
 */
export const usedFrom = async ({ store, clock }, held) => {
  const sources = await store.all(
    `SELECT token_id, address, client, relayed, first_seen, last_seen, requests,
            allowed_by
       FROM token_sources WHERE token_id IN (${LIVE_SUBJECTS})
      ORDER BY token_id, last_seen DESC, address`
  );
  const activity = await store.all(
    `SELECT token_id, kind, SUM(requests) AS requests FROM token_activity
      WHERE hour >= ? AND token_id IN (${LIVE_SUBJECTS})
      GROUP BY token_id, kind`,
    [clock.now() - TOKEN_ACTIVITY_MS - HOUR_MS]
  );
  /** @type {Map<string, TokenUse>} */
  const used = new Map();

  /**
   * @param {string} subject - A token id or scope
   * @returns {TokenUse} Its entry
   */
  const of = subject => {
    const entry = used.get(subject) ?? unused();

    used.set(subject, entry);

    return entry;
  };

  for (const row of sources) {
    of(row.token_id).sources.push(toSource(row));
  }

  for (const row of activity) {
    const name = row.kind === 'would-hold' ? 'wouldHold' : row.kind;

    of(row.token_id).activity[
      /** @type {keyof TokenUse['activity']} */ (name)
    ] = Number(row.requests);
  }

  for (const { subject, ...hold } of held) {
    of(subject).held.push(hold);
  }

  const tokens = await store.all(
    `SELECT id, ${SUBJECT} AS subject FROM api_tokens`
  );

  return new Map(
    tokens.flatMap(({ id, subject }) => {
      const use = used.get(subject);

      return use ? [[id, use]] : [];
    })
  );
};

/**
 * Deletes counts past their time, and the addresses of tokens that are gone
 * once nothing was seen of them for as long: until then they say where a
 * revoked token had been.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<void>}
 */
export const pruneUse = async ({ store, clock }) => {
  const before = clock.now() - TOKEN_ACTIVITY_MS;

  await store.run('DELETE FROM token_activity WHERE hour < ?', [
    before - HOUR_MS,
  ]);
  await store.run(
    `DELETE FROM token_sources
      WHERE last_seen < ? AND token_id NOT IN (${LIVE_SUBJECTS})`,
    [before]
  );
};
