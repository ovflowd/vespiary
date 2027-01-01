import { notFound } from '#core/errors.mjs';
import { safeLabel } from '#messaging/style.mjs';

import {
  GUARD_LEARN_MS,
  GUARD_REPORT_EVERY_MS,
  NEW_ADDRESSES_TOLD,
  TOKEN_ADDRESS_MAX,
  TOKEN_CLIENT_MAX,
  TOKEN_HOLDS_MAX,
  TOKEN_HOLDS_MS,
  TOKEN_TRIED_MAX,
} from './token-guard-constants.mjs';
import { SUBJECT } from './token-sources.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */
/**
 * @import {
 *   GuardRule,
 *   NewAddress,
 *   TokenHold,
 * } from './token-models.d.ts'
 */

/** The longest label of a token an alert names. */
const LABEL_MAX = 80;

/** Why a rule holds. The gate's rule is refused for good, and says its own. */
const WHY = {
  /**
   * @param {string} address - Where the request came from
   * @returns {string} The reason
   */
  'new-address': address =>
    `${address} is not yet a known address of this token`,
  /** @returns {string} The reason */
  'new-token': () => 'this token was made less than an hour ago',
  /** @returns {string} The reason */
  burst: () =>
    'this token made too many sensitive or refused requests in a minute',
};

/**
 * @param {GuardRule[]} rules - The rules that hold
 * @param {string} address - Where the request came from
 * @returns {string} Why, in words
 */
const whyOf = (rules, address) =>
  rules
    .flatMap(rule =>
      rule === 'guard'
        ? ['no token may turn the confirmation gate off']
        : [WHY[rule](address)]
    )
    .join(' and ');

/**
 * What a held request is answered with.
 *
 * @param {GuardRule[]} rules - The rules that hold
 * @param {string} address - Where the request came from
 * @returns {string} The message
 */
export const refusal = (rules, address) => {
  const held = `Held by the guard: ${whyOf(rules, address)}. Nothing was changed.`;

  return rules.includes('guard')
    ? `${held} A person does that on the dashboard, under Settings.`
    : `${held} An owner, or the person the token belongs to, can allow this token from ${address} on the dashboard, under API tokens.`;
};

/**
 * Text a caller had a part in, as an alert in chat may show it.
 *
 * @param {string} text - The words
 * @param {number} max - The longest shown
 * @returns {string} Them without markup or a way to pass for a link
 */
const named = (text, max) => safeLabel(text, max) ?? '(hidden)';

/**
 * Whether a thing may be told now: once in a while for one token and reason,
 * whichever member of a cluster asks first, so that no thief floods the chat.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} subject - The token
 * @param {string} reason - What it is about
 * @param {number} at - When
 * @returns {Promise<boolean>} True for the one who tells it
 */
const claim = async ({ store }, subject, reason, at) => {
  const written = await store.run(
    `INSERT INTO token_marks (token_id, reason, at) VALUES (?, ?, ?)
     ON CONFLICT (token_id, reason) DO UPDATE SET at = excluded.at
     WHERE token_marks.at <= ?`,
    [subject, reason, at, at - GUARD_REPORT_EVERY_MS]
  );

  return written.changes > 0;
};

/**
 * Lists what was refused, so a person can allow it, and tells the owners.
 * The gate's rule is not listed: nothing allows that.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {TokenHold & { subject: string, label: string, personId?: string,
 * rules: GuardRule[] }} hold - What was refused
 * @returns {Promise<void>}
 */
export const saveHold = async (deps, hold) => {
  const { store, tx } = deps;
  const { subject, address, line, rules, client, tried, at } = hold;

  if (!rules.includes('guard')) {
    await store.run(
      `INSERT INTO token_holds
         (token_id, address, line, rule, client, tried, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (token_id, address, line) DO UPDATE SET
         rule = excluded.rule, client = excluded.client,
         tried = excluded.tried, at = excluded.at`,
      [subject, address, line, rules.join(' '), client, tried, at]
    );
    await store.run(
      `DELETE FROM token_holds
        WHERE token_id = ? AND (address, line) NOT IN (
          SELECT address, line FROM token_holds WHERE token_id = ?
          ORDER BY at DESC, address, line LIMIT ?)`,
      [subject, subject, TOKEN_HOLDS_MAX]
    );
  }

  let news = false;

  for (const rule of rules) {
    const claimed = await claim(deps, subject, `held:${rule}`, at);

    news ||= claimed;
  }

  if (!news) {
    return;
  }

  const label = named(hold.label, LABEL_MAX);
  const from = named(address, TOKEN_ADDRESS_MAX);

  await tx.append('alert', null, {
    kind: 'token.guard',
    level: 'error',
    alertTitle: `Token guard held “${label}” at ${from}: ${whyOf(rules, from)}`,
    text: `Client: ${named(client, TOKEN_CLIENT_MAX)}. It tried: ${named(tried || line, TOKEN_TRIED_MAX)}. Allow it or revoke it under API tokens.`,
    tellPerson: hold.personId,
  });
};

/**
 * Tells the owners, and the token's person, that a token was used from an
 * address it had not been seen at.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {NewAddress} use - The token and where from
 * @returns {Promise<void>}
 */
export const tellNewAddress = async (deps, use) => {
  const row = await deps.store.get(
    `SELECT COUNT(*) AS told FROM token_marks
      WHERE token_id = ? AND reason LIKE 'address:%' AND at > ?`,
    [use.subject, use.at - GUARD_REPORT_EVERY_MS]
  );
  const more = Number(row?.told) >= NEW_ADDRESSES_TOLD;
  const claimed = await claim(
    deps,
    use.subject,
    more ? 'more-addresses' : `address:${use.address}`,
    use.at
  );

  if (!claimed) {
    return;
  }

  const label = named(use.label, LABEL_MAX);
  const from = named(use.address, TOKEN_ADDRESS_MAX);

  await deps.tx.append('alert', null, {
    kind: 'token.address',
    level: 'warn',
    alertTitle: more
      ? `The token “${label}” was used from more new addresses than are named one by one. Not you? Revoke it`
      : `A new address used the token “${label}”: ${from}. Not you? Revoke it`,
    text: `${more ? `The latest is ${from}. ` : ''}Client: ${named(use.client, TOKEN_CLIENT_MAX)}. If that was not you, revoke the token under API tokens.`,
    tellPerson: use.personId,
  });
};

/**
 * Lets a token act from an address: a person's decision, which ends what held
 * it there.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ tokenId: string, address: string, by: string }} given - The token,
 * the address and who allows it
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_NOT_FOUND` for an
 * address the token was neither seen nor held at
 */
export const allowAddress = ({ store, clock, tx }, { tokenId, address, by }) =>
  tx.run(async () => {
    const token = await store.get(
      `SELECT ${SUBJECT} AS subject, label FROM api_tokens WHERE id = ?`,
      [tokenId]
    );
    const subject = token?.subject;
    const seen = await store.get(
      `SELECT client FROM token_sources WHERE token_id = ? AND address = ?
       UNION ALL
       SELECT client FROM token_holds WHERE token_id = ? AND address = ?`,
      [subject ?? '', address, subject ?? '', address]
    );

    if (!subject || !seen) {
      throw notFound(`the token ${tokenId} was not used from ${address}`);
    }

    const at = clock.now();

    await store.run(
      `INSERT INTO token_sources
         (token_id, address, client, first_seen, last_seen, requests,
          allowed_by, allowed_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (token_id, address) DO UPDATE SET
         allowed_by = excluded.allowed_by, allowed_at = excluded.allowed_at`,
      [subject, address, seen.client, at, at, by, at]
    );
    await store.run(
      'DELETE FROM token_holds WHERE token_id = ? AND address = ?',
      [subject, address]
    );
    // A change of what the guard holds is told at once, however many.
    await tx.append('alert', null, {
      kind: 'token.guard',
      level: 'warn',
      alertTitle: `The token guard now lets “${named(token.label, LABEL_MAX)}” act from ${named(address, TOKEN_ADDRESS_MAX)}`,
      text: 'If nobody you know allowed that, revoke the token under API tokens.',
    });
  });

/**
 * Notes when a person approved an MCP client. Its access token is made anew
 * every hour, so the token says nothing of how old the sign-in is.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} subject - The client's sign-in for that person
 * @returns {Promise<void>}
 */
export const noteSignIn = async ({ store, clock }, subject) => {
  await store.run(
    `INSERT INTO token_marks (token_id, reason, at) VALUES (?, 'signed-in', ?)
     ON CONFLICT (token_id, reason) DO UPDATE SET at = excluded.at`,
    [subject, clock.now()]
  );
};

/**
 * Forgets what a sign-in was trusted with once it is revoked: an address it was
 * allowed at is allowed no more, and none counts as known for having carried it
 * before. The client may sign in again under the same name.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} subject - The client's sign-in for that person
 * @returns {Promise<void>}
 */
export const forgetTrust = async ({ store, clock }, subject) => {
  await store.run(
    `UPDATE token_sources
        SET allowed_by = NULL, allowed_at = NULL, first_seen = ?
      WHERE token_id = ?`,
    [clock.now(), subject]
  );
};

/**
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<number | null>} Until when an unknown address is only
 * reported, null for an instance that was never upgraded
 */
export const reportsUntil = async ({ store }) => {
  const row = await store.get(
    "SELECT at FROM token_marks WHERE token_id = '' AND reason = 'upgraded'"
  );

  return row ? Number(row.at) + GUARD_LEARN_MS : null;
};

/**
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<(TokenHold & { subject: string })[]>} What was refused
 * lately and not allowed since, latest first
 */
export const listHolds = async ({ store, clock }) => {
  const rows = await store.all(
    `SELECT token_id, address, line, rule, client, tried, at FROM token_holds
      WHERE at >= ? ORDER BY at DESC, address, line`,
    [clock.now() - TOKEN_HOLDS_MS]
  );

  return rows.map(row => ({
    subject: row.token_id,
    address: row.address,
    line: row.line,
    rules: /** @type {GuardRule[]} */ (row.rule.split(' ')),
    client: row.client,
    tried: row.tried,
    at: Number(row.at),
  }));
};

/**
 * Forgets holds past their time, and what was told long enough ago to be told
 * again.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<void>}
 */
export const pruneHolds = async ({ store, clock }) => {
  await store.run('DELETE FROM token_holds WHERE at < ?', [
    clock.now() - TOKEN_HOLDS_MS,
  ]);
  await store.run(
    `DELETE FROM token_marks
      WHERE token_id <> '' AND reason <> 'signed-in' AND at < ?`,
    [clock.now() - GUARD_REPORT_EVERY_MS]
  );
};
