import { cutText } from '#core/text.mjs';

import { MAX_DETAIL_LENGTH } from './constants.mjs';

/**
 * @import {
 *   AccountCredential,
 *   Capabilities,
 *   CredentialEnvFor,
 *   PaneHints,
 *   UsageEntry,
 *   UsageReport,
 * } from './types.d.ts'
 */

/**
 * The first line of a CLI's output, trimmed and capped for a status detail.
 *
 * @param {string} text - Output of the CLI
 * @returns {string} The first line, or an empty string
 */
export const firstLine = text =>
  cutText(text.split('\n', 1)[0]?.trim() ?? '', MAX_DETAIL_LENGTH);

export { parseJsonLine } from '#web/lib/provider-lines.mjs';

/**
 * A token count as reported by a CLI: a non-negative integer, zero when absent
 * or malformed.
 *
 * @param {unknown} value - The reported count
 * @returns {number} The count, rounded
 */
export const count = value => {
  if (typeof value === 'boolean') {
    return 0;
  }

  const number = Number(value);

  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
};

/**
 * A reported cost in USD, keeping "not reported" apart from zero.
 *
 * @param {unknown} value - The reported cost
 * @returns {number | null} The cost, or null when absent or malformed
 */
export const money = value => {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    typeof value === 'boolean'
  ) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? number : null;
};

/**
 * Normalises a partial usage report into a complete entry.
 *
 * @param {Partial<UsageEntry>} entry - Fields as the parser read them
 * @returns {UsageEntry} The entry with every count and the cost normalised
 */
export const usageEntry = entry => ({
  model: entry.model ?? null,
  inputTokens: count(entry.inputTokens),
  outputTokens: count(entry.outputTokens),
  cacheReadTokens: count(entry.cacheReadTokens),
  cacheWriteTokens: count(entry.cacheWriteTokens),
  reasoningTokens: count(entry.reasoningTokens),
  costUsd: money(entry.costUsd),
});

/**
 * The fields of an Anthropic-style `usage` object (Claude Code's messages and
 * Grok Build's usage events share it).
 *
 * @param {Record<string, any>} usage - The `usage` object of an event
 * @returns {Partial<UsageEntry>} Input, output and cache token counts
 */
export const messageUsageFields = usage => ({
  inputTokens: usage.input_tokens,
  outputTokens: usage.output_tokens,
  cacheReadTokens: usage.cache_read_input_tokens,
  cacheWriteTokens: usage.cache_creation_input_tokens,
});

/**
 * Entries of a per-model `modelUsage` map, which Claude Code and Grok Build
 * put on their final event.
 *
 * @param {unknown} modelUsage - The event's `modelUsage` field
 * @returns {UsageEntry[] | null} One entry per model, or null when the map is
 * absent or empty
 */
const modelUsageEntries = modelUsage => {
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const models = Object.entries(modelUsage);
  if (models.length === 0) {
    return null;
  }

  return models.map(([model, value]) =>
    usageEntry({
      model,
      inputTokens: value?.inputTokens,
      outputTokens: value?.outputTokens,
      reasoningTokens: value?.reasoningTokens,
      cacheReadTokens: value?.cacheReadInputTokens,
      cacheWriteTokens: value?.cacheCreationInputTokens,
      costUsd: value?.costUSD,
    })
  );
};

/**
 * A run's totals from the final event Claude Code and Grok Build print: per
 * model when it has `modelUsage`, else one entry from its `usage` and
 * `total_cost_usd`.
 *
 * @param {Record<string, any>} event - The final event (`result`, `end` or
 * `error`)
 * @returns {UsageReport | undefined} The total report, if the event has usage
 */
export const runTotalUsage = event => {
  const perModel = modelUsageEntries(event.modelUsage);
  if (perModel) {
    if (perModel.length === 1 && perModel[0]) {
      perModel[0].costUsd ??= money(event.total_cost_usd);
    }
    return { scope: 'total', entries: perModel };
  }

  if (!event.usage || typeof event.usage !== 'object') {
    return undefined;
  }

  return {
    scope: 'total',
    entries: [
      usageEntry({
        ...messageUsageFields(event.usage),
        reasoningTokens: event.usage.reasoning_tokens,
        costUsd: money(event.total_cost_usd),
      }),
    ],
  };
};

/**
 * A capability set with everything off except the given overrides.
 *
 * @param {Partial<Capabilities>} overrides - The capabilities the adapter has
 * @returns {Capabilities} The complete capability set
 */
export const capabilities = overrides => ({
  orchestrator: false,
  swarm: false,
  headless: false,
  interactive: false,
  hooks: false,
  sandbox: false,
  mcp: false,
  ...overrides,
});

/**
 * A TOML basic string. JSON escapes are a subset of TOML's for the characters
 * that occur in URLs, paths and names.
 *
 * @param {string} value - The string to quote
 * @returns {string} The quoted TOML string
 */
export const tomlString = value => JSON.stringify(value);

/**
 * The variables carrying an account's credential, or none without an account.
 *
 * @param {CredentialEnvFor} credentialEnvFor - The adapter's credential mapping
 * @param {AccountCredential | null | undefined} account - The account the run
 * uses
 * @returns {Record<string, string>} The credential variables
 */
export const accountEnv = (credentialEnvFor, account) =>
  account
    ? credentialEnvFor(account.authKind, account.secret, account.home)
    : {};

/**
 * A copy of pane hints, so an adapter never hands out arrays another adapter
 * shares.
 *
 * @param {Readonly<PaneHints>} hints - The hints to copy
 * @returns {PaneHints} Fresh arrays with the same patterns
 */
export const copyPaneHints = hints => ({
  ...(hints.composer && { composer: hints.composer }),
  busy: [...hints.busy],
  ...(hints.busyFooter && { busyFooter: [...hints.busyFooter] }),
  ...(hints.done && { done: [...hints.done] }),
  ...(hints.queued && { queued: [...hints.queued] }),
  ...(hints.queuedPrompt && { queuedPrompt: [...hints.queuedPrompt] }),
  ready: [...hints.ready],
  dialog: [...hints.dialog],
  limited: [...hints.limited],
  prompt: [...hints.prompt],
  reply: [...hints.reply],
  ...(hints.failed && { failed: [...hints.failed] }),
  login: [...hints.login],
  ...(hints.signedOut && {
    signedOut: {
      footer: [...hints.signedOut.footer],
      notice: [...hints.signedOut.notice],
      refusal: [...hints.signedOut.refusal],
    },
  }),
  setup: [...hints.setup],
  ...(hints.select && { select: [...hints.select] }),
  ...(hints.question && { question: [...hints.question] }),
  ...(hints.prompts && {
    prompts: hints.prompts.map(prompt => ({
      ...prompt,
      match: [...prompt.match],
      ...(prompt.options && { options: [...prompt.options] }),
    })),
  }),
});
