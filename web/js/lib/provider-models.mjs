import { signal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';

import { api } from './api.mjs';
import { authState } from './session.mjs';

/** @import { AuthState } from '../types.d.ts' */
/** @import { Catalogue } from './model-choices.mjs' */

/** How long rows share an answer: runs since then may name another default. */
const KEEP_MS = 10 * 60_000;

/** @typedef {{ at: number, answer: Promise<Catalogue | null> }} Lookup */

/** @type {WeakMap<AuthState, Map<string, Lookup>>} */
let lookups = new WeakMap();

/** Counts the changes to a provider's defaults made here. */
export const providerModelsVersion = signal(0);

/** Every label asks again, after a change to what a provider gives. */
export const forgetProviderModels = () => {
  lookups = new WeakMap();
  providerModelsVersion.value += 1;
};

/**
 * Share a provider lookup across rows, including while it is in flight.
 *
 * @param {AuthState} session - Current viewer
 * @param {string} provider - Provider id
 * @returns {Promise<Catalogue | null>} Its models, null when they did not load
 */
const modelsFor = (session, provider) => {
  const cache = lookups.get(session) ?? new Map();
  lookups.set(session, cache);
  const known = cache.get(provider);
  if (known && Date.now() - known.at < KEEP_MS) {
    return known.answer;
  }

  /** @returns {Promise<Catalogue | null>} The provider's models */
  const load = async () => {
    try {
      const catalogue = await api.get(
        `/providers/${encodeURIComponent(provider)}/models`
      );
      return Array.isArray(catalogue?.models) ? catalogue : null;
    } catch {
      cache.delete(provider);
      return null;
    }
  };
  const answer = load();
  cache.set(provider, { at: Date.now(), answer });
  return answer;
};

/**
 * A provider's models and defaults, asked once for every label that needs
 * them.
 *
 * @param {string} provider - Provider id, empty when none is needed
 * @returns {Catalogue | null | undefined} Undefined until the answer is in,
 * null when they did not load
 */
export const useProviderModels = provider => {
  const session = authState.value;
  const saved = providerModelsVersion.value;
  const [loaded, setLoaded] = useState(
    /** @type {{ provider: string, models: Catalogue | null } | null} */ (null)
  );
  useEffect(() => {
    let active = true;
    /** Ignore a response for a previous session or an unmounted row. */
    const resolve = async () => {
      if (!provider || !session?.user) {
        return;
      }
      const models = await modelsFor(session, provider);
      if (active) {
        setLoaded({ provider, models });
      }
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [session, provider, saved]);
  return loaded?.provider === provider ? loaded.models : undefined;
};
