import { isDeepStrictEqual } from 'node:util';

import { KV } from './constants.mjs';
import { readTranscriptUsage } from './transcripts.mjs';

/** @import { ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { TranscriptCursor, UsageSource } from './types.d.ts' */

/**
 * Counts a tmux session's tokens from the CLI's transcripts, keeping its cursor
 * in the key-value store so a daemon restart continues where the last run
 * stopped.
 */
export class TranscriptUsage {
  /** @type {UsageSource | null} */
  #source = null;

  /**
   * Creates the counter of one controller.
   *
   * @param {OrchestratorRuntime} runtime - The shared runtime
   */
  constructor(runtime) {
    this.runtime = runtime;
    this.key = `transcripts:${runtime.nodeId}`;
  }

  /**
   * Saves where counting stopped.
   *
   * @returns {Promise<void>}
   */
  async #save() {
    const source = this.#source;
    if (!source) {
      return;
    }

    await this.runtime.services.kv.set(KV, this.key, {
      ...source.cursor,
      provider: source.provider,
      accountId: source.accountId,
    });
  }

  /**
   * Starts counting a new session's usage from `cursor`, or stops counting when
   * its transcripts are not read.
   *
   * @param {ProviderAdapter} adapter - The session's provider
   * @param {string | null} accountId - The account it runs with
   * @param {TranscriptCursor | null} cursor - Where its usage starts
   * @returns {Promise<void>}
   */
  async start(adapter, accountId, cursor) {
    this.#source = cursor
      ? {
          provider: adapter.id,
          accountId,
          parseLine: adapter.parseOutputLine,
          cursor,
        }
      : null;
    await this.#save();
  }

  /**
   * Resumes counting a running session's usage where the last daemon run
   * stopped.
   *
   * @param {string} providerId - The provider the settings select
   * @returns {Promise<string | null>} The session's account, when the saved
   * cursor is that provider's
   */
  async adopt(providerId) {
    const saved = await this.runtime.services.kv.get(KV, this.key);
    if (saved?.provider !== providerId) {
      return null;
    }

    const { provider, accountId, ...cursor } = saved;
    this.#source = {
      provider,
      accountId,
      parseLine: this.runtime.getProvider(provider).parseOutputLine,
      cursor,
    };

    return accountId;
  }

  /**
   * Records the usage the transcripts gained since the last read.
   *
   * @returns {Promise<boolean>} True when it spent tokens since: a reply got
   * through
   */
  async collect() {
    const source = this.#source;
    if (!source) {
      return false;
    }

    try {
      const read = await readTranscriptUsage(source.cursor, source.parseLine);
      if (isDeepStrictEqual(read.cursor, source.cursor)) {
        return false;
      }

      source.cursor = read.cursor;
      await this.runtime.recordUsage(read.entries, {
        provider: source.provider,
        accountId: source.accountId,
        model: null,
      });
      await this.#save();

      return read.entries.some(
        entry => entry.inputTokens + entry.outputTokens > 0
      );
    } catch (error) {
      this.runtime.log.warn(
        { err: error },
        "could not read the orchestrator's transcripts for its usage"
      );

      return false;
    }
  }

  /**
   * Stops counting: the session ended.
   *
   * @returns {void}
   */
  clear() {
    this.#source = null;
  }
}
