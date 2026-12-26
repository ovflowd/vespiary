import { useEffect, useState } from 'preact/hooks';

import { api } from './api.mjs';

/** @import { Reference, ReferenceSearch } from './references.d.ts' */

const trigger =
  /(?:^|\s)(@([\w.-]*)|((?:[\w.-]+\/)+[\w.-]+)?([#!])([\w.-]*))$/u;

/**
 * Read the reference under the caret while leaving slash commands alone.
 * @param {string} text - Composer value
 * @param {number} caret - Current insertion point
 * @returns {{ start: number; end: number; search: { host?: "gitlab" | undefined; q: string; repo: string; kind: "person" | "issue" | "pull" | undefined } } | null} The token bounds and lookup filters at the caret, or null outside a reference.
 */
export const referenceQuery = (text, caret) => {
  const match = trigger.exec(text.slice(0, caret));
  if (!match) {
    return null;
  }
  const [, token, person, repo, marker, q] = match;
  /** @type {ReferenceSearch['kind']} */
  let kind;
  if (marker === '!') {
    kind = 'pull';
  }
  if (person !== undefined) {
    kind = 'person';
  }
  return {
    start: caret - token.length,
    end: caret,
    search: {
      q: person ?? q,
      repo,
      kind,
      ...(marker === '!' ? { host: /** @type {const} */ ('gitlab') } : {}),
    },
  };
};

/**
 * Use the daemon's authenticated directory and forge search.
 * @param {ReferenceSearch} query - Pickable reference
 * @param {AbortSignal} signal - Cancel a superseded request
 * @returns {Promise<Reference[]>} Suggestions
 */
export const searchReferences = async (query, signal) => {
  if (query.kind !== 'person' && !query.project && !query.repo) {
    return [];
  }
  const params = new URLSearchParams({ q: query.q });
  for (const [key, value] of Object.entries(query)) {
    if (value) {
      params.set(key, value);
    }
  }
  const response = await api.get(`/references/search?${params}`, { signal });
  return response.items;
};

/**
 * Debounce typing and ignore responses for old queries.
 * @param {ReferenceSearch | null} query - The latest search
 * @param {typeof searchReferences} [load] - Search implementation
 * @returns {Reference[]} Current results
 */
export const useReferenceSearch = (query, load = searchReferences) => {
  const [results, setResults] = useState(
    /** @type {{key:string, items:Reference[]}} */ ({ key: '', items: [] })
  );
  const key = query ? JSON.stringify(query) : '';
  useEffect(() => {
    if (!key) {
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const items = await load(JSON.parse(key), controller.signal);
        if (!controller.signal.aborted) {
          setResults({ key, items });
        }
      } catch {
        if (!controller.signal.aborted) {
          setResults({ key, items: [] });
        }
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, load]);
  return results.key === key ? results.items : [];
};

/**
 * Store an unambiguous canonical URL or server-issued mention ID in plain text.
 * @param {Reference} item - Selected reference
 * @returns {string} The literal reference inserted into the draft.
 */
export const referenceText = item => (item.id ? `@${item.id}` : item.url);

/**
 * Keep the key short enough for inline text and tables.
 * @param {Reference} item - Item metadata
 * @returns {string} The readable reference label, including repository and key when available.
 */
export const referenceLabel = item => {
  const repo = item.path?.split('/').at(-1) ?? '';
  const marker = item.host === 'gitlab' && item.kind === 'pull' ? '!' : '#';
  if (item.id) {
    return `@${item.title}`;
  }
  if (item.kind === 'repo') {
    return repo;
  }
  if (item.kind === 'commit') {
    return `${repo}@${item.key?.slice(0, 7)}`;
  }
  return `${repo}${marker}${item.key}`;
};

/**
 * Recognize forge-shaped HTTPS paths before asking the daemon to resolve them.
 * @param {string} href - Already sanitized Markdown destination
 * @returns {boolean} Whether the URL is an HTTPS reference with a repository path.
 */
export const referenceUrl = href => {
  const url = URL.parse(href);
  return (
    url?.protocol === 'https:' && /^(?:\/[\w.-]+){2,}\/?$/.test(url.pathname)
  );
};
