import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openStore } from "../../src/store/index.js";

/** @import { Store } from '../../src/store/types.js' */

/** Set to a postgres URL (e.g. postgres://user:pass@127.0.0.1:5432/db) to run the store tests against postgres too. */
export const PG_URL = process.env.VESPIARY_TEST_PG_URL;

/** Drivers to run driver-parametrized tests against: always sqlite, postgres when VESPIARY_TEST_PG_URL is set. */
export const DRIVERS = /** @type {('sqlite' | 'postgres')[]} */ (PG_URL ? ["sqlite", "postgres"] : ["sqlite"]);

/**
 * A fresh, migrated store: sqlite in a temp dir, or a throwaway postgres schema.
 * @param {'sqlite' | 'postgres'} driver
 * @param {{ migrate?: boolean }} [options]
 * @returns {Promise<{ store: Store, cleanup: () => Promise<void> }>}
 */
export async function createTestStore(driver, options = {}) {
  if (driver === "sqlite") {
    const dir = await mkdtemp(join(tmpdir(), "vespiary-store-"));
    const store = openStore({ driver: "sqlite", path: join(dir, "test.db") });
    if (options.migrate ?? true) await migrate(store);
    return {
      store,
      cleanup: async () => {
        await store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  }
  if (!PG_URL) throw new Error("VESPIARY_TEST_PG_URL is not set");
  const schema = `vsp_test_${randomBytes(6).toString("hex")}`;
  const admin = openStore({ driver: "postgres", url: PG_URL });
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const store = openStore({ driver: "postgres", url: PG_URL, schema });
  if (options.migrate ?? true) await migrate(store);
  return {
    store,
    cleanup: async () => {
      await store.close();
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
    },
  };
}
