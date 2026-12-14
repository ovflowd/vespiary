import { z } from "zod";

import { PROVIDER_IDS } from "../config/settings.js";
import { conflict, invalid, notFound, unavailable } from "../core/errors.js";
import { ID_PREFIX, newId } from "../core/ids.js";
import { fromFlag, fromJson, parseInput, toFlag, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { SecretsService } from './secrets.js' */

export const AUTH_KINDS = /** @type {const} */ (["api_key", "oauth_token", "cli_login"]);

/**
 * @typedef {object} Account
 * @property {string} id
 * @property {string} provider
 * @property {string} label
 * @property {'api_key' | 'oauth_token' | 'cli_login'} authKind
 * @property {{ set: boolean, fingerprint?: string }} secret
 * @property {boolean} enabled
 * @property {number} weight
 * @property {Record<string, unknown>} limits
 * @property {number} createdAt
 * @property {number | null} lastUsedAt
 * @property {string | null} lastError
 * @property {number | null} lastErrorAt
 */

/**
 * @typedef {(account: Account, credential: string | null) => Promise<{ ok: boolean, detail?: string }>} AccountTester
 */

const label = z.string().trim().min(1).max(100);
const limits = z.record(z.string(), z.unknown());

const createSchema = z
  .strictObject({
    provider: z.enum(PROVIDER_IDS),
    label,
    authKind: z.enum(AUTH_KINDS),
    secret: z
      .string()
      .min(1)
      .max(64 * 1024)
      .nullable()
      .optional(),
    enabled: z.boolean().default(true),
    weight: z.number().int().min(1).max(1000).default(1),
    limits: limits.default({}),
  })
  .refine((input) => input.authKind === "cli_login" || Boolean(input.secret), {
    message: "api_key and oauth_token accounts need a secret",
    path: ["secret"],
  });

const updateSchema = z.strictObject({
  label: label.optional(),
  secret: z
    .string()
    .min(1)
    .max(64 * 1024)
    .nullable()
    .optional(),
  enabled: z.boolean().optional(),
  weight: z.number().int().min(1).max(1000).optional(),
  limits: limits.optional(),
});

/**
 * @param {ServiceDeps} deps
 * @param {{ secrets: SecretsService }} services
 */
export function createAccountsService({ store, tx, clock }, { secrets }) {
  /** @type {Map<string, AccountTester>} */
  const testers = new Map();

  /**
   * @param {any} row
   * @returns {Promise<Account>}
   */
  const toAccount = async (row) => {
    /** @type {Account['secret']} */
    let secret = { set: false };
    if (row.secret_id) {
      const meta = await secrets.get(row.secret_id).catch(() => null);
      if (meta) secret = { set: true, fingerprint: meta.fingerprint };
    }
    return {
      id: row.id,
      provider: row.provider,
      label: row.label,
      authKind: row.auth_kind,
      secret,
      enabled: fromFlag(row.enabled),
      weight: Number(row.weight),
      limits: fromJson(row.limits, {}),
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
      lastError: row.last_error ?? null,
      lastErrorAt: row.last_error_at === null || row.last_error_at === undefined ? null : Number(row.last_error_at),
    };
  };

  /** @param {string} id */
  const getRow = async (id) => {
    const row = await store.get("SELECT * FROM accounts WHERE id = ?", [id]);
    if (!row) throw notFound(`account ${id} not found`);
    return row;
  };

  const service = {
    /**
     * @param {{ provider?: string, enabled?: boolean }} [query]
     * @returns {Promise<Account[]>}
     */
    async list(query = {}) {
      /** @type {string[]} */
      const where = [];
      /** @type {(string | number)[]} */
      const params = [];
      if (query.provider) {
        where.push("provider = ?");
        params.push(query.provider);
      }
      if (query.enabled !== undefined) {
        where.push("enabled = ?");
        params.push(toFlag(query.enabled));
      }
      const rows = await store.all(
        `SELECT * FROM accounts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY provider, created_at`,
        params,
      );
      /** @type {Account[]} */
      const out = [];
      for (const row of rows) {
        const account = await toAccount(row);
        out.push(account);
      }
      return out;
    },

    /**
     * @param {string} id
     * @returns {Promise<Account>}
     */
    async get(id) {
      const row = await getRow(id);
      return toAccount(row);
    },

    /**
     * @param {z.input<typeof createSchema>} input  `secret` is plaintext (or an existing `secret:<id>` ref)
     * @returns {Promise<Account>}
     */
    async create(input) {
      const data = parseInput(createSchema, input, "account");
      const id = newId(ID_PREFIX.account);
      await tx.run(async () => {
        const existing = await store.get("SELECT id FROM accounts WHERE provider = ? AND label = ?", [
          data.provider,
          data.label,
        ]);
        if (existing) throw conflict(`account ${data.provider}/${data.label} already exists`);
        let ref = null;
        if (data.secret) {
          ref = await secrets.toRef(data.secret, {
            kind: `account.${data.authKind}`,
            label: `${data.provider}/${data.label}`,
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
            ref ? ref.slice("secret:".length) : null,
            toFlag(data.enabled),
            data.weight,
            toJson(data.limits),
            clock.now(),
          ],
        );
      });
      return service.get(id);
    },

    /**
     * @param {string} id
     * @param {z.input<typeof updateSchema>} patch
     * @returns {Promise<Account>}
     */
    async update(id, patch) {
      const data = parseInput(updateSchema, patch, "account update");
      await tx.run(async () => {
        const row = await getRow(id);
        /** @type {string[]} */
        const sets = [];
        /** @type {(string | number | null)[]} */
        const params = [];
        if (data.label !== undefined) {
          sets.push("label = ?");
          params.push(data.label);
        }
        if (data.enabled !== undefined) {
          sets.push("enabled = ?");
          params.push(toFlag(data.enabled));
        }
        if (data.weight !== undefined) {
          sets.push("weight = ?");
          params.push(data.weight);
        }
        if (data.limits !== undefined) {
          sets.push("limits = ?");
          params.push(toJson(data.limits));
        }
        if (data.secret !== undefined) {
          if (data.secret === null) {
            if (row.auth_kind !== "cli_login") throw invalid("only cli_login accounts can drop their secret");
            sets.push("secret_id = NULL");
          } else if (row.secret_id) {
            await secrets.update(row.secret_id, data.secret);
          } else {
            const ref = await secrets.toRef(data.secret, {
              kind: `account.${row.auth_kind}`,
              label: `${row.provider}/${row.label}`,
            });
            sets.push("secret_id = ?");
            params.push(ref.slice("secret:".length));
          }
          sets.push("last_error = NULL", "last_error_at = NULL");
        }
        if (sets.length > 0) await store.run(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
        if (data.secret === null && row.secret_id) await secrets.remove(row.secret_id);
      });
      return service.get(id);
    },

    /** @param {string} id */
    async remove(id) {
      await tx.run(async () => {
        const row = await getRow(id);
        await store.run("DELETE FROM accounts WHERE id = ?", [id]);
        if (row.secret_id) await secrets.remove(row.secret_id).catch(() => {});
      });
    },

    /**
     * In-process only (executor): the account's credential plaintext, or null for cli_login accounts.
     * @param {string} id
     * @returns {Promise<string | null>}
     */
    async credential(id) {
      const row = await getRow(id);
      return row.secret_id ? secrets.reveal(row.secret_id) : null;
    },

    /** @param {string} id */
    async markUsed(id) {
      await store.run("UPDATE accounts SET last_used_at = ? WHERE id = ?", [clock.now(), id]);
    },

    /**
     * @param {string} id
     * @param {string | null} error  null clears it
     */
    async setError(id, error) {
      await store.run("UPDATE accounts SET last_error = ?, last_error_at = ? WHERE id = ?", [
        error === null ? null : error.slice(0, 2000),
        error === null ? null : clock.now(),
        id,
      ]);
    },

    /**
     * Enabled accounts for a provider, best candidate first: no recent error inside `cooldownMs`, then higher weight,
     * then least recently used.
     * @param {string} provider
     * @param {{ cooldownMs?: number }} [options]
     * @returns {Promise<Account[]>}
     */
    async candidates(provider, options = {}) {
      const cooldownMs = options.cooldownMs ?? 15 * 60_000;
      const now = clock.now();
      const accounts = await service.list({ provider, enabled: true });
      return accounts
        .filter((account) => account.lastErrorAt === null || now - account.lastErrorAt >= cooldownMs)
        .toSorted((a, b) => b.weight - a.weight || (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
    },

    /**
     * The account a run uses, marked as used: the pinned one (it must belong to `provider` and be enabled), else
     * `prefer` while it is a candidate (a session to resume lives in that account's home), else the best candidate,
     * else, when every account is cooling down after an error, the one whose error is oldest rather than none.
     * @param {string} provider
     * @param {{ pinned?: string | null, prefer?: string | null, cooldownMs?: number }} [options]
     * @returns {Promise<Account | null>}
     */
    async pick(provider, options = {}) {
      let account;
      if (options.pinned) {
        account = await service.get(options.pinned);
        if (account.provider !== provider) {
          throw invalid(`account ${account.label} belongs to ${account.provider}, not ${provider}`);
        }
        if (!account.enabled) throw conflict(`account ${account.label} is disabled`);
      } else {
        const candidates = await service.candidates(provider, { cooldownMs: options.cooldownMs });
        account = candidates.find((candidate) => candidate.id === options.prefer) ?? candidates[0];
        if (!account) {
          const enabled = await service.list({ provider, enabled: true });
          account = enabled.toSorted((a, b) => (a.lastErrorAt ?? 0) - (b.lastErrorAt ?? 0))[0];
        }
      }
      if (!account) return null;
      await service.markUsed(account.id);
      return account;
    },

    /**
     * Providers (slice P) register how to verify an account.
     * @param {string} provider
     * @param {AccountTester} tester
     * @returns {() => void}
     */
    registerTester(provider, tester) {
      testers.set(provider, tester);
      return () => {
        if (testers.get(provider) === tester) testers.delete(provider);
      };
    },

    /**
     * @param {string} id
     * @returns {Promise<{ ok: boolean, detail?: string }>}
     */
    async test(id) {
      const account = await service.get(id);
      const tester = testers.get(account.provider);
      if (!tester) throw unavailable(`no account tester registered for provider ${account.provider}`);
      const credential = await service.credential(id);
      const result = await tester(account, credential);
      await service.setError(id, result.ok ? null : (result.detail ?? "test failed"));
      return result;
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createAccountsService>} AccountsService */
