import { z } from 'zod';

import { GITHUB_API, LATEST_TTL_MS, VESPIARY_REPO } from './constants.mjs';

/** @import { UpdatesDeps } from './types.d.ts' */

const repositories = {
  vespiary: VESPIARY_REPO,
  claude: 'anthropics/claude-code',
  codex: 'openai/codex',
};

export const releaseParams = z.strictObject({
  component: z.enum(['vespiary', 'claude', 'codex']),
});

const release = z.object({
  tag_name: z
    .string()
    .max(80)
    .regex(/^(?:rust-)?v?\d+\.\d+\.\d+[\w.+-]*$/),
  draft: z.literal(false),
  published_at: z.iso.datetime().nullable(),
  body: z.string().nullable(),
});

/**
 * Read public releases only from the fixed upstream repositories.
 * @param {UpdatesDeps} deps - Credential-free fetcher
 * @param {keyof typeof repositories} component - Dashboard selection
 * @returns {Promise<{ version: string;
 * url: string;
 * date: string | null;
 * notes: string;
 * }[]>} Validated releases with normalized version tags.
 */
const history = async (deps, component) => {
  const repo = repositories[component];
  const body = await deps.fetchJson(
    `${GITHUB_API}/repos/${repo}/releases?per_page=30`
  );
  const rows = z.array(z.unknown()).max(30).parse(body);
  return rows.flatMap(row => {
    const { data } = release.safeParse(row);
    if (!data) {
      return [];
    }
    return [
      {
        version: data.tag_name.replace(/^(?:rust-)?v/, ''),
        url: `https://github.com/${repo}/releases/tag/${data.tag_name}`,
        date: data.published_at,
        notes: data.body?.slice(0, 65536) ?? '',
      },
    ];
  });
};

/**
 * Share requests across nodes and readers to conserve GitHub's anonymous quota.
 * @param {UpdatesDeps} deps - Lookup dependencies
 * @returns {(component: keyof typeof repositories) => ReturnType<typeof
 * history>} A lookup that reuses the per-component release cache.
 */
export const releaseFeed = deps => {
  /** @type {Map<string, {until:number, result:ReturnType<typeof history>}>} */
  const cache = new Map();
  /**
   * @param {keyof typeof repositories} component - Selected feed
   * @returns {ReturnType<typeof history>}
   * The cached or fetched history, possibly empty after a failed lookup.
   */
  return async component => {
    const cached = cache.get(component);
    const now = Date.now();
    const result =
      cached && cached.until > now ? cached.result : history(deps, component);
    if (result !== cached?.result) {
      cache.set(component, { until: now + LATEST_TTL_MS, result });
    }
    try {
      const releases = await result;
      return releases;
    } catch {
      cache.set(component, {
        until: now + 300_000,
        result: Promise.resolve([]),
      });
      return [];
    }
  };
};
