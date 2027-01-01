import { describeReset } from '#providers/limits.mjs';

import { EXHAUSTED_KV } from './constants.mjs';

/** @import { ExecutorRuntime } from './types.d.ts' */

/**
 * Raises an alert about a provider's accounts on the events log.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ kind: string, level: 'info' | 'warn', provider: string, text: string,resetsAt?:number }}
 * alert - What to raise
 * @returns {Promise<void>}
 */
const raise = async (runtime, { kind, level, provider, text, resetsAt }) => {
  await runtime.ctx.services.eventsLog.append('alert', {
    subject: { kind: 'provider', id: provider },
    data: {
      level,
      kind,
      provider,
      text,
      details: { resetsAt },
      subjectTitle: provider,
    },
  });
};

/**
 * Tells the humans once when every account of a provider that queued jobs need
 * waits for a usage limit to reset (the queue holds those jobs meanwhile), and
 * once when one comes back. Only the leader watches, so a cluster raises each
 * alert once.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const watchExhaustion = async runtime => {
  const { ctx } = runtime;
  if (!ctx.isLeader()) {
    return;
  }

  const { services } = ctx;
  const exhausted = await services.accounts.exhausted();
  const stored = await services.kv.get(
    EXHAUSTED_KV.namespace,
    EXHAUSTED_KV.key
  );
  /** @type {Record<string, number>} */
  const saved = stored ?? {};
  /** @type {Record<string, number>} */
  const next = {};
  /** @type {Set<string>} */
  let needed = new Set();

  if (exhausted.some(({ provider }) => !(provider in saved))) {
    needed = await services.queue.queuedProviders();
  }

  for (const { provider, until } of exhausted) {
    if (provider in saved) {
      next[provider] = until;
    } else if (needed.has(provider)) {
      next[provider] = until;
      await raise(runtime, {
        kind: 'executor.provider_exhausted',
        resetsAt: until,
        level: 'warn',
        provider,
        text: `Every ${provider} account for automatic runs has hit its usage limit: the queue holds ${provider} jobs until the first one resets ${describeReset(until)}. Running jobs of other providers keep going.`,
      });
    }
  }

  for (const provider of Object.keys(saved)) {
    if (!(provider in next)) {
      await raise(runtime, {
        kind: 'executor.provider_available',
        level: 'info',
        provider,
        text: `A ${provider} account is available again: the queue runs ${provider} jobs again.`,
      });
    }
  }

  if (JSON.stringify(next) !== JSON.stringify(saved)) {
    await services.kv.set(EXHAUSTED_KV.namespace, EXHAUSTED_KV.key, next);
  }
};
