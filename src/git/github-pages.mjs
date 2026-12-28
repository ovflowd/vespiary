import { z } from 'zod';

/** Record each identity immediately so duplicates within a page count too.
 * @param {Set<string|number>} seen - Identities from this request so far
 * @param {(string|number)[]} keys - Identities in the next page
 * @returns {boolean} Whether every result was new
 */
export function recordPage(seen, keys) {
  for (const key of keys) {
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
}

/** @template T
 * @param {(path:string)=>Promise<any>} get - Host API
 * @param {string} path - List endpoint
 * @param {z.ZodType<T>} schema - Required host fields
 * @returns {Promise<T[]>} All pages returned by the repository host.
 */
export async function pages(get, path, schema) {
  const rows = [];
  for (let page = 1; ; page++) {
    const raw = await get(`${path}per_page=100&page=${page}`);
    const items = z.array(schema).parse(raw);
    rows.push(...items);
    if (items.length < 100) {
      return rows;
    }
  }
}
