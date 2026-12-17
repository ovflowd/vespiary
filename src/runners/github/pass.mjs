import { hasErrorCode } from '#core/errors.mjs';

import { runnerLayout } from '../manifest.mjs';
import { createGithubClient } from './client.mjs';
import {
  LIST_INTERVAL_MS,
  MAX_BACKOFF_MS,
  RELEASE_INTERVAL_MS,
  VISIBILITY_TTL_MS,
} from './constants.mjs';
import { poolCredential } from './credential.mjs';
import { githubOptions, parseScope } from './options.mjs';
import {
  checkScope,
  deleteRunner,
  deprecation,
  listRunners,
} from './registrar.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ReconcilerDeps,
 *   RunnerManifest,
 *   RunnerPool,
 * } from '../types.d.ts'
 */
/**
 * @import {
 *   GithubClient,
 *   GithubOptions,
 *   GithubRunner,
 *   SlotJob,
 * } from './types.d.ts'
 */

/**
 * What the reconciler remembers of a GitHub pool between ticks. It is only a
 * cache: after a daemon restart everything is read again before any mint.
 *
 * @typedef {object} GithubMemo
 * @property {string} secretVersion - The credential the client was made
 * for: the pool's secret version or its git account's
 * @property {GithubClient | null} client - The pool's client
 * @property {{ at: number, allowed: boolean, reason: string | null,
 * groupId: number, warnings: string[] } | null} scope - The last visibility
 * check
 * @property {{ at: number, etag: string | null,
 * runners: GithubRunner[], truncated?: boolean } | null} list - The last
 * runner list, and whether the scope had more runners than it reads
 * @property {{ at: number, version: string | null,
 * deprecatesAt: number | null }} release - The runner in the cache
 * @property {number} failures - GitHub calls that failed in a row
 * @property {number} updatedAt - The pool version the scope was checked for
 */

/** The shortest back-off after a GitHub error or a failed runner. */
const MIN_BACKOFF_MS = 30_000;

/**
 * An exponential back-off, capped at 15 minutes.
 *
 * @param {number} failures - Failures in a row, from 1
 * @returns {number} The wait in ms
 */
export const backoff = failures =>
  Math.min(MIN_BACKOFF_MS * 2 ** Math.max(failures - 1, 0), MAX_BACKOFF_MS);

/**
 * A fresh memo for a pool.
 *
 * @returns {GithubMemo} The memo
 */
export const newGithubMemo = () => ({
  secretVersion: '',
  client: null,
  scope: null,
  list: null,
  release: { at: 0, version: null, deprecatesAt: null },
  failures: 0,
  updatedAt: 0,
});

/**
 * One reconcile pass over a GitHub pool: its options and scope, the GitHub
 * calls it may make, and the problems and errors they raised.
 */
export class GithubPass {
  /**
   * Sets up the pass.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {ReconcilerDeps} deps - systemd, files, GitHub and the host
   * @param {{ pool: RunnerPool, manifest: RunnerManifest,
   * memo: GithubMemo }} target - The pool, the install and the memo
   */
  constructor(ctx, deps, { pool, manifest, memo }) {
    this.ctx = ctx;
    this.deps = deps;
    this.pool = pool;
    this.manifest = manifest;
    this.memo = memo;
    this.layout = runnerLayout(manifest);
    this.now = ctx.clock.now();
    this.options = /** @type {GithubOptions} */ (
      githubOptions.parse(pool.options)
    );
    this.scope = parseScope(this.options.scope);
    /** @type {Set<string>} */
    this.problems = new Set();
    /** @type {string | null} */
    this.lastError = null;
    const previous = /** @type {Record<string, any>} */ (pool.status);

    this.blockedUntil = Number(previous.backoffUntil ?? 0);

    if (this.blockedUntil > this.now) {
      // A pass inside a back-off makes no call, so it learns nothing new:
      // the failure that started it still stands, for the alert and the
      // dashboard alike.
      this.lastError =
        typeof previous.lastError === 'string' ? previous.lastError : null;

      if (
        Array.isArray(previous.problems) &&
        previous.problems.includes('register')
      ) {
        this.problems.add('register');
      }
    }
    /** @type {(SlotJob & { slot: number, runner: string | null })[]} */
    this.finished = [];
    this.log = ctx.log.child({ component: 'runners', pool: pool.name });
  }

  /**
   * Whether GitHub may be called now: a client exists and no back-off runs.
   *
   * @returns {boolean} True when it may
   */
  get online() {
    return this.memo.client !== null && this.now >= this.blockedUntil;
  }

  /**
   * Whether the scope was refused at its last check.
   *
   * @returns {boolean} True when it was
   */
  get blocked() {
    return this.memo.scope?.allowed === false;
  }

  /**
   * Runs a GitHub call. A rate limit or an error backs the whole pool off
   * (`retry-after` first, then exponentially) and is recorded; the caller
   * gets undefined.
   *
   * @template T
   * @param {(client: GithubClient) => Promise<T>} call - The call
   * @returns {Promise<T | undefined>} Its result
   */
  async api(call) {
    const client = this.memo.client;

    if (!client || !this.online) {
      return undefined;
    }

    try {
      const result = await call(client);

      // Only a call that went through ends a run of failures: a pass
      // inside a back-off makes none.
      this.memo.failures = 0;

      return result;
    } catch (error) {
      this.memo.failures += 1;

      const limited = hasErrorCode(error, 'E_RATE_LIMITED');
      const retry = Number(
        /** @type {any} */ (error)?.details?.retryAfterMs ?? 0
      );
      const wait = Math.max(limited ? retry : 0, backoff(this.memo.failures));

      this.blockedUntil = this.now + wait;
      this.lastError = error instanceof Error ? error.message : String(error);

      if (!limited) {
        this.problems.add('register');
      }

      this.log.warn({ err: this.lastError }, 'GitHub call failed; backing off');

      return undefined;
    }
  }

  /**
   * Makes the pool's client from its stored credential, once per version.
   *
   * @returns {Promise<void>}
   */
  async connect() {
    const memo = this.memo;

    try {
      const found = await poolCredential(
        this.ctx.services,
        this.pool,
        this.options
      );

      if (memo.client && memo.secretVersion === found.version) {
        return;
      }

      memo.client = null;

      if (!found.credential) {
        this.lastError = `no GitHub credential: vespiary runners set ${this.pool.name} --account <git account>, --app-id <id> --app-key @key.pem, or --github-token -`;
        this.problems.add('register');

        return;
      }

      memo.client = createGithubClient(
        this.deps.github,
        found.credential,
        this.scope
      );
      memo.secretVersion = found.version;
      memo.scope = null;
    } catch (error) {
      memo.client = null;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.problems.add('register');
    }
  }

  /**
   * Checks the scope's visibility and runner group when the last check is
   * older than five minutes. A refusal blocks every mint, and idle runners
   * are deregistered.
   *
   * @returns {Promise<void>}
   */
  async checkVisibility() {
    const last = this.memo.scope;

    if (last && this.now - last.at < VISIBILITY_TTL_MS) {
      return;
    }

    const result = await this.api(client =>
      checkScope(client, this.scope, this.options)
    );

    if (result) {
      this.memo.scope = { at: this.now, ...result };
    }
  }

  /**
   * Reads this pool's registrations, at most every 30 seconds, with the
   * last ETag.
   *
   * @param {string} prefix - The pool's name prefix
   * @returns {Promise<void>}
   */
  async readRunners(prefix) {
    const last = this.memo.list;

    if (last && this.now - last.at < LIST_INTERVAL_MS) {
      return;
    }

    const result = await this.api(client =>
      listRunners(client, this.scope, { prefix, etag: last?.etag ?? null })
    );

    if (result === null && last) {
      this.memo.list = { ...last, at: this.now };
    } else if (result) {
      this.memo.list = { at: this.now, ...result };

      if (result.truncated) {
        this.log.warn(
          'the scope has more runners than Vespiary reads; some of its own may be missed'
        );
      }
    }
  }

  /**
   * Keeps the verified runner in the cache current, and reads when its
   * version stops getting jobs.
   *
   * @returns {Promise<void>}
   */
  async refreshRelease() {
    const release = this.memo.release;

    if (release.version && this.now - release.at < RELEASE_INTERVAL_MS) {
      return;
    }

    const version = await this.api(client =>
      this.deps.host.ensureRunner({
        root: this.layout.root,
        client,
        scope: this.scope,
        arch: this.manifest.github?.arch ?? 'x64',
      })
    );

    if (!version) {
      return;
    }

    const deprecatesAt = await this.api(client =>
      deprecation(client, this.scope, version)
    );

    this.memo.release = {
      at: this.now,
      version,
      deprecatesAt: deprecatesAt ?? null,
    };
  }

  /**
   * Deletes a registration. Unknown (undefined) when GitHub could not be
   * asked.
   *
   * @param {number} id - The runner id
   * @returns {Promise<'deleted' | 'gone' | 'busy' | undefined>} What
   * happened
   */
  async deregister(id) {
    const result = await this.api(client =>
      deleteRunner(client, this.scope, id)
    );
    const list = this.memo.list;

    if (result && result !== 'busy' && list) {
      list.runners = list.runners.filter(runner => runner.id !== id);
    }

    return result;
  }
}
