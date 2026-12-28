import { z } from 'zod';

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
