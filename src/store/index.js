import { VespiaryError } from "../core/errors.js";
import { migrate } from "./migrate.js";
import { openPostgresStore } from "./postgres.js";
import { openSqliteStore } from "./sqlite.js";

/** @import { Store } from './types.js' */

/**
 * @param {{ driver: 'sqlite' | 'postgres', url?: string | null, path?: string, schema?: string,
 *   log?: import('pino').Logger }} options  sqlite takes `path` (or `url` as a path / `:memory:`)
 * @returns {Store}
 */
export function openStore(options) {
  if (options.driver === "sqlite") {
    const path = options.path ?? options.url;
    if (!path) throw new VespiaryError("E_INVALID", "sqlite store needs a path");
    return openSqliteStore({ path });
  }
  if (options.driver === "postgres") {
    if (!options.url) throw new VespiaryError("E_INVALID", "postgres store needs a url");
    return openPostgresStore({ url: options.url, schema: options.schema, log: options.log });
  }
  throw new VespiaryError("E_INVALID", `unknown store driver: ${String(options.driver)}`);
}

/**
 * Throws when the store does not answer a trivial query.
 * @param {Store} store
 */
export async function pingStore(store) {
  await store.get("SELECT 1 AS ok");
}

export { migrate };
