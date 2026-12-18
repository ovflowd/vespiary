import { z } from 'zod';

import { accountProviderId } from '#config/fields.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound, unavailable } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { scrubText } from '#core/scrub.mjs';

import { exhausted, limitedNow, setCooldown } from './account-limits.mjs';
import {
  ACCOUNT_COOLDOWN_MS,
  ACCOUNT_ERROR_MAX,
  ACCOUNT_LABEL_MAX,
  AUTH_KINDS,
  MAX_ACCOUNT_WEIGHT,
  SECRET_MAX_BYTES,
} from './constants.mjs';
import { refToId } from './secrets.mjs';
import { forgetAccountWindows, rankByHeadroom } from './usage-windows.mjs';
import {
  bindOperations,
  fromFlag,
  fromJson,
  num,
  parseInput,
  toFlag,
  toJson,
} from './utils.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/**
 * @import {
 *   Account,
 *   AccountsDeps,
 *   AccountsService,
 *   AccountTester,
 *   PickOptions,
 *   SecretsService,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

const label = z.string().trim().min(1).max(ACCOUNT_LABEL_MAX);
const limits = z.record(z.string(), z.unknown());
const secret = z.string().min(1).max(SECRET_MAX_BYTES).nullable().optional();
const weight = z.number().int().min(1).max(MAX_ACCOUNT_WEIGHT);

export const createSchema = z
  .strictObject({
    provider: accountProviderId,
    label,
    authKind: z.enum(AUTH_KINDS),
    secret,
    enabled: z.boolean().default(true),
    weight: weight.default(1),
    limits: limits.default({}),
  })
  .refine(input => input.authKind === 'cli_login' || Boolean(input.secret), {
    message: 'api_key and oauth_token accounts need a secret',
    path: ['secret'],
  });

export const updateSchema = z.strictObject({
  label: label.optional(),
  secret,
  enabled: z.boolean().optional(),
  weight: weight.optional(),
  limits: limits.optional(),
});

/**
 * Maps an `accounts` row; the secret shows only whether it is set and its
 * fingerprint.
 *
 * @param {AccountsDeps} deps - The secrets service
 * @param {Row} row - The row
 * @returns {Promise<Account>} The account
 */
const toAccount = async ({ secretsService }, row) => {
  /** @type {Account['secret']} */
  let secretState = { set: false };

  if (row.secret_id) {
    try {
      const meta = await secretsService.get(row.secret_id);

      secretState = { set: true, fingerprint: meta.fingerprint };
    } catch {
      // A dangling secret id reads as no secret.
    }
  }

  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    authKind: row.auth_kind,
    secret: secretState,
    enabled: fromFlag(row.enabled),
    weight: Number(row.weight),
    limits: fromJson(row.limits, {}),
    createdAt: Number(row.created_at),
    lastUsedAt: num(row.last_used_at),
    lastError: scrubText(row.last_error ?? '', ACCOUNT_ERROR_MAX) || null,
    lastErrorAt: num(row.last_error_at),
    cooldownUntil: num(row.cooldown_until),
  };
};

/**
 * Reads an `accounts` row.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The account id
 * @returns {Promise<Row>} The row
 */
const getRow = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM accounts WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`account ${id} not found`);
  }

  return row;
};

/**
 * Stores a plaintext credential (or checks an existing ref).
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {string} value - The plaintext or a `secret:<id>` ref
 * @param {{ authKind: string, name: string }} owner - The account's auth
 * kind and `provider/label`
 * @returns {Promise<string>} The secret id
 */
const storeCredential = async (secrets, value, { authKind, name }) => {
  const ref = await secrets.toRef(value, {
    kind: `account.${authKind}`,
    label: name,
  });

  return refToId(ref);
};

/**
 * Lists accounts, by provider and age.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {{ provider?: string, enabled?: boolean }} [query] - Filters
 * @returns {Promise<Account[]>} The accounts
 */
const list = async (deps, query = {}) => {
  /** @type {string[]} */
  const where = [];
  /** @type {SqlValue[]} */
  const params = [];

  if (query.provider) {
    where.push('provider = ?');
    params.push(query.provider);
  }

  if (query.enabled !== undefined) {
    where.push('enabled = ?');
    params.push(toFlag(query.enabled));
  }

  const rows = await deps.store.all(
    `SELECT * FROM accounts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY provider, created_at`,
    params
  );
  /** @type {Account[]} */
  const accounts = [];

  for (const row of rows) {
    const account = await toAccount(deps, row);

    accounts.push(account);
  }

  return accounts;
};

/**
 * An account by id, its secret replaced by whether it has one.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The account id
 * @returns {Promise<Account>} The account
 */
const get = async (deps, id) => {
  const row = await getRow(deps, id);

  return toAccount(deps, row);
};

/**
 * Adds a provider account.
 *
 * @param {AccountsDeps} deps - The store, transactor, clock and secrets
 * service
 * @param {z.input<typeof createSchema>} input - The account; `secret` is
 * plaintext or an existing `secret:<id>` ref
 * @returns {Promise<Account>} The account
 */
const create = async (deps, input) => {
  const { store, tx, clock, secretsService } = deps;
  const data = parseInput(createSchema, input, 'account');
  const id = newId(ID_PREFIX.account);

  await tx.run(async () => {
    const existing = await store.get(
      'SELECT id FROM accounts WHERE provider = ? AND label = ?',
      [data.provider, data.label]
    );

    if (existing) {
      throw conflict(`account ${data.provider}/${data.label} already exists`);
    }

    let secretId = null;

    if (data.secret) {
      secretId = await storeCredential(secretsService, data.secret, {
        authKind: data.authKind,
        name: `${data.provider}/${data.label}`,
      });
    }

    await store.run(
      `INSERT INTO accounts (id, provider, label, auth_kind, secret_id, enabled, weight, limits, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.provider,
        data.label,
        data.authKind,
        secretId,
        toFlag(data.enabled),
        data.weight,
        toJson(data.limits),
        clock.now(),
      ]
    );
  });

  return get(deps, id);
};

/**
 * The SET clauses for an account's new credential. A replaced secret keeps
 * its id; a new one is stored; dropping one is only allowed for `cli_login`.
 * Any change clears the account's last error.
 *
 * @param {AccountsDeps} deps - The secrets service
 * @param {Row} row - The account's row
 * @param {string | null} value - The new credential, or null to drop it
 * @returns {Promise<{ sets: string[], params: SqlValue[] }>} The clauses and
 * their parameters
 */
const credentialChange = async ({ secretsService }, row, value) => {
  /** @type {string[]} */
  const sets = [];
  /** @type {SqlValue[]} */
  const params = [];

  if (value === null) {
    if (row.auth_kind !== 'cli_login') {
      throw invalid('only cli_login accounts can drop their secret');
    }

    sets.push('secret_id = NULL');
  } else if (row.secret_id) {
    await secretsService.update(row.secret_id, value);
  } else {
    const secretId = await storeCredential(secretsService, value, {
      authKind: row.auth_kind,
      name: `${row.provider}/${row.label}`,
    });

    sets.push('secret_id = ?');
    params.push(secretId);
  }

  sets.push(
    'last_error = NULL',
    'last_error_at = NULL',
    'cooldown_until = NULL'
  );

  return { sets, params };
};

/**
 * Changes an account; a dropped secret is deleted.
 *
 * @param {AccountsDeps} deps - The store, transactor and secrets service
 * @param {string} id - The account id
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @returns {Promise<Account>} The updated account
 */
const update = async (deps, id, patch) => {
  const data = parseInput(updateSchema, patch, 'account update');

  await deps.tx.run(async () => {
    const row = await getRow(deps, id);
    /** @type {[string, SqlValue | undefined][]} */
    const fields = [
      ['label = ?', data.label],
      [
        'enabled = ?',
        data.enabled === undefined ? undefined : toFlag(data.enabled),
      ],
      ['weight = ?', data.weight],
      [
        'limits = ?',
        data.limits === undefined ? undefined : toJson(data.limits),
      ],
    ];
    const changed = /** @type {[string, SqlValue][]} */ (
      fields.filter(([, value]) => value !== undefined)
    );
    const sets = changed.map(([clause]) => clause);
    const params = changed.map(([, value]) => value);

    if (data.secret !== undefined) {
      const credential = await credentialChange(deps, row, data.secret);

      sets.push(...credential.sets);
      params.push(...credential.params);
    }

    if (sets.length > 0) {
      await deps.store.run(
        `UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`,
        [...params, id]
      );
    }

    if (data.secret !== undefined) {
      await forgetAccountWindows(deps, id);
    }

    if (data.secret === null && row.secret_id) {
      await deps.secretsService.remove(row.secret_id);
    }
  });

  return get(deps, id);
};

/**
 * Deletes an account and its secret.
 *
 * @param {AccountsDeps} deps - The store, transactor and secrets service
 * @param {string} id - The account id
 * @returns {Promise<void>}
 */
const remove = (deps, id) =>
  deps.tx.run(async () => {
    const row = await getRow(deps, id);

    await deps.store.run('DELETE FROM accounts WHERE id = ?', [id]);
    await forgetAccountWindows(deps, id);

    if (!row.secret_id) {
      return;
    }

    try {
      await deps.secretsService.remove(row.secret_id);
    } catch {
      // Already gone: nothing left to clean up.
    }
  });

/**
 * In-process only (executor): the account's credential.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The account id
 * @returns {Promise<string | null>} The plaintext, or null for `cli_login`
 * accounts
 */
const credential = async (deps, id) => {
  const row = await getRow(deps, id);

  return row.secret_id ? deps.secretsService.reveal(row.secret_id) : null;
};

/**
 * Notes that a run used an account.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The account id
 * @returns {Promise<void>}
 */
const markUsed = async ({ store, clock }, id) => {
  await store.run('UPDATE accounts SET last_used_at = ? WHERE id = ?', [
    clock.now(),
    id,
  ]);
};

/**
 * Records or clears an account's last error.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The account id
 * @param {string | null} error - The error, or null to clear it
 * @returns {Promise<void>}
 */
const setError = async ({ store, clock }, id, error) => {
  await store.run(
    'UPDATE accounts SET last_error = ?, last_error_at = ? WHERE id = ?',
    [
      error === null ? null : scrubText(error, ACCOUNT_ERROR_MAX),
      error === null ? null : clock.now(),
      id,
    ]
  );
};

/**
 * Enabled accounts for a provider, best candidate first: no recent error
 * inside `cooldownMs`, no usage limit before its reset and no usage window
 * reported full, then higher weight, then more headroom in its usage windows,
 * then least recently used.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {{ cooldownMs?: number }} [options] - How long an error rules an
 * account out
 * @returns {Promise<Account[]>} The candidates
 */
const candidates = async (deps, provider, options = {}) => {
  const cooldownMs = options.cooldownMs ?? ACCOUNT_COOLDOWN_MS;
  const now = deps.clock.now();
  const accounts = await list(deps, { provider, enabled: true });
  const free = accounts.filter(
    account =>
      (account.lastErrorAt === null ||
        now - account.lastErrorAt >= cooldownMs) &&
      !limitedNow(account, now)
  );

  return rankByHeadroom(deps, free, now);
};

/**
 * Reads a pinned account, which must belong to the provider and be enabled.
 *
 * @param {AccountsDeps} deps - The store and secrets service
 * @param {string} id - The pinned account id
 * @param {string} provider - The provider the run needs
 * @returns {Promise<Account>} The account
 */
const pinnedAccount = async (deps, id, provider) => {
  const account = await get(deps, id);

  if (account.provider !== provider) {
    throw invalid(
      `account ${account.label} belongs to ${account.provider}, not ${provider}`
    );
  }

  if (!account.enabled) {
    throw conflict(`account ${account.label} is disabled`);
  }

  return account;
};

/**
 * The best account to use: `prefer` while it is a candidate, else the best
 * candidate, else, when every account is cooling down after an error, the
 * one past or nearest its usage-limit reset, then with the oldest error,
 * rather than none. The executor holds a provider's jobs while every account
 * waits for a reset, so only the orchestrator gets here then.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {PickOptions} options - The preferred account and cooldown
 * @returns {Promise<Account | undefined>} The account, if any is enabled
 */
const bestAccount = async (deps, provider, options) => {
  const ranked = await candidates(deps, provider, {
    cooldownMs: options.cooldownMs,
  });
  const best =
    ranked.find(candidate => candidate.id === options.prefer) ?? ranked[0];

  if (best) {
    return best;
  }

  const enabled = await list(deps, { provider, enabled: true });
  const now = deps.clock.now();
  /**
   * When an account's usage limit resets, or 0 when it has none now.
   *
   * @param {Account} account - The account
   * @returns {number} The reset
   */
  const resetOf = account =>
    limitedNow(account, now)
      ? /** @type {number} */ (account.cooldownUntil)
      : 0;

  return enabled.toSorted(
    (a, b) =>
      resetOf(a) - resetOf(b) || (a.lastErrorAt ?? 0) - (b.lastErrorAt ?? 0)
  )[0];
};

/**
 * The account a run uses, marked as used: the pinned one, else the preferred
 * or best one. A session to resume lives in its account's home, hence
 * `prefer`.
 *
 * @param {AccountsDeps} deps - The store, clock and secrets service
 * @param {string} provider - The provider
 * @param {PickOptions} [options] - A pinned or preferred account, and the
 * cooldown
 * @returns {Promise<Account | null>} The account, or null when the provider
 * has no enabled account
 */
const pick = async (deps, provider, options = {}) => {
  let account;

  if (options.pinned) {
    account = await pinnedAccount(deps, options.pinned, provider);
  } else {
    account = await bestAccount(deps, provider, options);
  }

  if (!account) {
    return null;
  }

  await markUsed(deps, account.id);

  return account;
};

/**
 * Registers how to verify a provider's accounts.
 *
 * @param {AccountsDeps} deps - The testers
 * @param {string} provider - The provider
 * @param {AccountTester} tester - The check
 * @returns {() => void} Unregisters the tester, unless replaced since
 */
const registerTester = ({ testers }, provider, tester) => {
  testers.set(provider, tester);

  return () => {
    if (testers.get(provider) === tester) {
      testers.delete(provider);
    }
  };
};

/**
 * Verifies an account with its provider's tester, and records the outcome as
 * its last error.
 *
 * @param {AccountsDeps} deps - The store, clock, secrets service and testers
 * @param {string} id - The account id
 * @param {string} [stage] - Private home for a pending CLI login
 * @returns {Promise<{ ok: boolean, detail?: string }>} The test's outcome
 */
const test = async (deps, id, stage) => {
  const account = await get(deps, id);
  const tester = deps.testers.get(account.provider);

  if (!tester) {
    throw unavailable(
      `no account tester registered for provider ${account.provider}`
    );
  }

  const secretValue = await credential(deps, id);
  const result = await tester(account, secretValue, stage);

  await setError(deps, id, result.ok ? null : (result.detail ?? 'test failed'));

  return result;
};

/**
 * Provider accounts (API keys, OAuth tokens, CLI logins) and how runs pick
 * one.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ secrets: SecretsService }} services - The secrets service
 * @returns The accounts service
 */
export const createAccountsService = (deps, { secrets }) =>
  bindOperations(
    { ...deps, secretsService: secrets, testers: new Map() },
    {
      list,
      get,
      create,
      update,
      remove,
      credential,
      markUsed,
      setError,
      setCooldown,
      exhausted,
      candidates,
      pick,
      registerTester,
      test,
    }
  );
