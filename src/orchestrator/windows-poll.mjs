import { WINDOWS_ENV_KEYS, WINDOWS_POLL_MS } from './constants.mjs';

/** @import { ObservedWindow, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * @typedef {object} WindowsSource
 * @property {ProviderAdapter} adapter - The session's provider
 * @property {string | null} accountId - The account it runs with
 * @property {Record<string, string>} env - The paths its CLI writes under
 * @property {number} since - When the session started: what its CLI wrote
 * before is another session's, maybe another account's
 */

/**
 * The variables of an environment that say where a CLI writes its files.
 *
 * @param {Record<string, string>} env - The session's environment
 * @returns {Record<string, string>} Only those paths
 */
const pathsOf = env =>
  Object.fromEntries(
    WINDOWS_ENV_KEYS.filter(name => typeof env[name] === 'string').map(name => [
      name,
      env[name],
    ])
  );

/**
 * Reads a tmux session's usage windows from the files its CLI writes (Codex's
 * session logs, Claude Code's status line file), at most once a minute. The
 * paths are kept in the key-value store so an adopted session is read too.
 */
export class WindowsPoll {
  /** @type {WindowsSource | null} */
  #source = null;

  #lastAt = Number.NEGATIVE_INFINITY;

  /**
   * Creates the poll of one controller.
   *
   * @param {OrchestratorRuntime} runtime - The shared runtime
   */
  constructor(runtime) {
    this.runtime = runtime;
    this.key = `windows:${runtime.nodeId}`;
  }

  /**
   * Starts reading a new session's windows.
   *
   * @param {ProviderAdapter} adapter - The session's provider
   * @param {string | null} accountId - The account it runs with
   * @param {Record<string, string>} env - Its environment
   * @returns {Promise<void>}
   */
  async start(adapter, accountId, env) {
    this.#lastAt = Number.NEGATIVE_INFINITY;
    this.#source = adapter.readUsageWindows
      ? {
          adapter,
          accountId,
          env: pathsOf(env),
          since: this.runtime.clock.now(),
        }
      : null;
    await this.runtime.kvSet(
      this.key,
      this.#source && {
        provider: adapter.id,
        accountId,
        env: this.#source.env,
        since: this.#source.since,
      }
    );
  }

  /**
   * Resumes reading a running session's windows after a daemon restart.
   *
   * @param {string} providerId - The provider the settings select
   * @returns {Promise<void>}
   */
  async adopt(providerId) {
    const saved = await this.runtime.kvGet(this.key);
    if (saved?.provider !== providerId) {
      this.#source = null;

      return;
    }

    this.#source = {
      adapter: this.runtime.getProvider(providerId),
      accountId: saved.accountId ?? null,
      env: pathsOf(saved.env ?? {}),
      since: Number(saved.since) || 0,
    };
  }

  /**
   * Records the newest windows, unless they were read less than a minute ago.
   *
   * @returns {Promise<void>}
   */
  async poll() {
    const source = this.#source;
    const now = this.runtime.clock.now();
    if (!source || now - this.#lastAt < WINDOWS_POLL_MS) {
      return;
    }

    this.#lastAt = now;
    await this.runtime.recordWindows([], source);
  }

  /**
   * Stops reading: the session ended.
   *
   * @returns {void}
   */
  clear() {
    this.#source = null;
  }
}

/**
 * The usage windows last seen for the session's account, or for the
 * provider's own login.
 *
 * @param {OrchestratorRuntime} runtime - The session owner
 * @param {string} provider - The provider the settings select
 * @returns {Promise<ObservedWindow[]>} The windows
 */
export const sessionWindows = async ({ services, session }, provider) => {
  const record = await services.usageWindows.get({
    provider: session?.provider ?? provider,
    accountId: session?.accountId ?? null,
  });

  return record?.windows ?? [];
};
