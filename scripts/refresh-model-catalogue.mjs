#!/usr/bin/env node
// Refreshes the model catalogue the dashboard and `vespiary models search`
// browse (src/providers/local/catalogue.json) from public pages, read only:
// each Ollama model's library page on ollama.com (it has no public API) and
// each MLX repo's Hugging Face model API. The list of models stays curated:
// only the models already in the file are refreshed, and a curated license or
// family is kept. `--write` saves the result; without it the changes are only
// printed.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const CATALOGUE = join(
  import.meta.dirname,
  '..',
  'src',
  'providers',
  'local',
  'catalogue.json'
);

const OLLAMA_LIBRARY = 'https://ollama.com/library';
const HUGGING_FACE_API = 'https://huggingface.co/api/models';
const TIMEOUT_MS = 30_000;

/** The capabilities ollama.com shows that the catalogue keeps. */
const CAPABILITIES = new Set(['tools', 'thinking', 'vision', 'embedding']);

const UNITS = /** @type {Record<string, number>} */ ({
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
});

/**
 * Bytes of a size as ollama.com writes it (`5.2GB`, decimal units).
 *
 * @param {string} text - The size
 * @returns {number | null} The bytes, or null when it is not a size
 */
export const parseSize = text => {
  const match = /^([\d.]+)\s*(KB|MB|GB|TB)$/i.exec(text.trim());

  if (!match) {
    return null;
  }

  return Math.round(Number(match[1]) * UNITS[match[2].toUpperCase()]);
};

/**
 * Decodes the few entities ollama.com's text uses.
 *
 * @param {string} text - HTML text
 * @returns {string} Plain text
 */
const unescape = text =>
  text
    .replaceAll('&amp;', '&')
    .replaceAll('&#39;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll(/\s+/g, ' ')
    .trim();

/**
 * What a model's library page says: its summary, its capabilities and each
 * tag with its download size and context window. Cloud tags, which run on
 * Ollama's servers, are left out.
 *
 * @param {string} html - The page
 * @param {string} name - The model, such as `qwen3`
 * @returns {{ description: string | null, tags: string[], variants: { id: string, label: string, sizeBytes: number, context: string | null }[] }}
 * What the page lists
 */
export const parseOllamaLibrary = (html, name) => {
  const description =
    /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? null;
  const tags = [
    ...html.matchAll(/<span class="[^"]*bg-indigo-50[^"]*">([^<]+)<\/span>/g),
  ]
    .map(match => match[1].trim())
    .filter(tag => CAPABILITIES.has(tag));
  const rows = html.matchAll(
    /<a href="\/library\/([^"]+)" class="sm:hidden[^"]*">([\s\S]*?)<\/a>/g
  );
  /** @type {Map<string, { id: string, label: string, sizeBytes: number, context: string | null }>} */
  const variants = new Map();

  for (const [, id, body] of rows) {
    const [model, label = 'latest'] = id.split(':');
    const facts = /<p class="flex text-neutral-500">([^<]*)<\/p>/.exec(body);
    const [size = '', context = ''] = unescape(facts?.[1] ?? '').split(' · ');
    const sizeBytes = parseSize(size);

    if (model !== name || label.includes('cloud') || sizeBytes === null) {
      continue;
    }

    variants.set(id, {
      id,
      label,
      sizeBytes,
      context: /context window/.test(context)
        ? context.replace(' context window', '')
        : null,
    });
  }

  return {
    description: description ? unescape(description) : null,
    tags: [...new Set(tags)],
    variants: withoutLatest([...variants.values()]),
  };
};

/**
 * The tags without `latest` when it is an alias of another, which becomes
 * the default instead.
 *
 * @template {{ label: string, sizeBytes: number, context: string | null }} V
 * @param {V[]} variants - The tags
 * @returns {(V & { default?: true })[]} The tags
 */
const withoutLatest = variants => {
  const latest = variants.find(variant => variant.label === 'latest');
  const same = variants.find(
    variant =>
      variant !== latest &&
      variant.sizeBytes === latest?.sizeBytes &&
      variant.context === latest.context
  );

  if (!latest || !same) {
    return variants;
  }

  return variants
    .filter(variant => variant !== latest)
    .map(variant =>
      variant === same ? { ...variant, default: true } : variant
    );
};

/**
 * A Hugging Face repo's download size and license, from its model API.
 *
 * @param {any} body - `GET /api/models/<repo>?blobs=true`
 * @returns {{ sizeBytes: number, license: string | null }} The sum of its
 * files and the license its card names
 */
export const parseHuggingFaceModel = body => ({
  sizeBytes: (body.siblings ?? []).reduce(
    (/** @type {number} */ sum, /** @type {any} */ file) =>
      sum + (Number(file.size) || 0),
    0
  ),
  license: body.cardData?.license ?? null,
});

/**
 * GETs a page, failing on anything but 200.
 *
 * @param {typeof fetch} fetcher - The fetch implementation
 * @param {string} url - The URL
 * @returns {Promise<Response>} The response
 */
const get = async (fetcher, url) => {
  const response = await fetcher(url, {
    headers: { 'user-agent': 'vespiary-catalogue-refresh' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }

  return response;
};

/**
 * Ollama rounds downloads on the public page. Keep the last snapshot if
 * the counters disappear from the markup.
 * @param {string} html - Library page
 * @returns {{updatedAt?:string, downloads?:number}} Published statistics
 */
const libraryStats = html => {
  const count =
    /<span[^>]*>([\d.,]+)([KMB]?)<\/span>\s*<span[^>]*>&nbsp;Downloads/.exec(
      html
    );
  const updated = Date.parse(/title="([^"]+ UTC)"/.exec(html)?.[1] ?? '');
  const units = /** @type {Record<string,number>} */ ({
    K: 1e3,
    M: 1e6,
    B: 1e9,
  });
  const downloads = count
    ? Number(count[1].replaceAll(',', '')) * (units[count[2]] ?? 1)
    : Number.NaN;
  return {
    ...(Number.isFinite(downloads) ? { downloads: Math.round(downloads) } : {}),
    ...(Number.isFinite(updated)
      ? { updatedAt: new Date(updated).toISOString().slice(0, 10) }
      : {}),
  };
};

/**
 * One Ollama model, refreshed from its library page.
 *
 * @param {any} entry - The catalogue entry
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<any>} The entry
 */
const refreshOllama = async (entry, fetcher) => {
  const response = await get(fetcher, `${OLLAMA_LIBRARY}/${entry.name}`);
  const html = await response.text();
  const page = parseOllamaLibrary(html, entry.name);

  if (page.variants.length === 0) {
    throw new Error(`${entry.name}: the library page lists no tags`);
  }

  return {
    ...entry,
    ...libraryStats(html),
    sourceUrl: `${OLLAMA_LIBRARY}/${entry.name}`,
    description: page.description ?? entry.description,
    tags: page.tags,
    variants: page.variants,
  };
};

/**
 * One MLX model, each of its repos refreshed from Hugging Face.
 *
 * @param {any} entry - The catalogue entry
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<any>} The entry
 */
const refreshMlx = async (entry, fetcher) => {
  const variants = [];
  let license = entry.license;
  let downloads = 0;
  let updatedAt = '';

  for (const variant of entry.variants) {
    const response = await get(
      fetcher,
      `${HUGGING_FACE_API}/${variant.id}?blobs=true`
    );
    const body = await response.json();
    const repo = parseHuggingFaceModel(body);

    const statsResponse = await get(
      fetcher,
      `${HUGGING_FACE_API}/${variant.id}?expand%5B%5D=downloadsAllTime&expand%5B%5D=lastModified`
    );
    const stats = await statsResponse.json();
    if (!Number.isSafeInteger(stats.downloadsAllTime) || !stats.lastModified) {
      throw new Error(`${variant.id}: missing repository statistics`);
    }
    downloads += stats.downloadsAllTime;
    const date = new Date(stats.lastModified).toISOString().slice(0, 10);
    if (date > updatedAt) {
      updatedAt = date;
    }
    license = repo.license ?? license;
    variants.push({ ...variant, sizeBytes: repo.sizeBytes });
  }

  return {
    ...entry,
    license,
    variants,
    downloads,
    updatedAt,
    sourceUrl: `https://huggingface.co/${variants[0].id}`,
  };
};

/**
 * The catalogue with every entry refreshed. An entry whose page fails keeps
 * what it had, and the failure is reported.
 *
 * @param {any} catalogue - The current catalogue
 * @param {{ fetcher?: typeof fetch, today?: string }} [options] - The fetch
 * implementation and the date to stamp
 * @returns {Promise<{ catalogue: any, failures: string[] }>} The refreshed
 * catalogue and what failed
 */
export const refresh = async (catalogue, options = {}) => {
  const fetcher = options.fetcher ?? fetch;
  const models = [];
  const failures = [];

  for (const entry of catalogue.models) {
    try {
      const next = await (entry.runtime === 'ollama'
        ? refreshOllama(entry, fetcher)
        : refreshMlx(entry, fetcher));

      models.push(next);
    } catch (error) {
      failures.push(/** @type {Error} */ (error).message);
      models.push(entry);
    }
  }

  return {
    catalogue: {
      refreshedAt: options.today ?? new Date().toISOString().slice(0, 10),
      models,
    },
    failures,
  };
};

/**
 * Refreshes the file, writing it only with `--write`.
 *
 * @param {string[]} argv - The arguments
 * @returns {Promise<void>}
 */
const main = async argv => {
  const text = await readFile(CATALOGUE, 'utf8');
  const { catalogue, failures } = await refresh(JSON.parse(text));

  for (const failure of failures) {
    process.stderr.write(`kept as it was: ${failure}\n`);
  }

  const variants = catalogue.models.reduce(
    (/** @type {number} */ sum, /** @type {any} */ entry) =>
      sum + entry.variants.length,
    0
  );

  process.stdout.write(
    `${catalogue.models.length} models, ${variants} variants, ${failures.length} failed\n`
  );

  if (argv.includes('--write')) {
    await writeFile(CATALOGUE, `${JSON.stringify(catalogue, null, 2)}\n`);
    process.stdout.write(`wrote ${CATALOGUE}; run npm run format\n`);
  }
};

if (import.meta.main) {
  await main(process.argv.slice(2));
}
