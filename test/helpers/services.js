import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEventBus } from "../../src/core/events.js";
import { createLogger } from "../../src/core/logger.js";
import { createPaths } from "../../src/core/paths.js";
import { createSecrets } from "../../src/core/secrets.js";
import { createServices } from "../../src/services/index.js";
import { createManualClock } from "./clock.js";
import { createTestStore } from "./stores.js";

/** @import { VespiaryEvent } from '../../src/core/events.js' */

export const TEST_KEY = Buffer.alloc(32, 7);

/**
 * Services over a fresh store with a manual clock, a silent logger and an event recorder.
 * @param {{ driver?: 'sqlite' | 'postgres', nodeId?: string, queue?: import('../../src/services/queue.js').QueueOptions,
 *   approvals?: { pollMs?: number } }} [options]
 */
export async function createTestServices(options = {}) {
  const { store, cleanup } = await createTestStore(options.driver ?? "sqlite");
  const home = await mkdtemp(join(tmpdir(), "vespiary-home-"));
  const clock = createManualClock();
  const events = createEventBus();
  /** @type {VespiaryEvent[]} */
  const recorded = [];
  events.on("*", (event) => recorded.push(event));
  const log = createLogger({ level: "silent" });
  const secrets = createSecrets(TEST_KEY);
  const paths = createPaths(home);
  const nodeId = options.nodeId ?? "n_test";
  const services = createServices({
    store,
    events,
    log,
    clock,
    secrets,
    paths,
    nodeId,
    queue: options.queue,
    approvals: options.approvals,
  });
  return {
    services,
    store,
    clock,
    events,
    recorded,
    paths,
    nodeId,
    /** @param {string} type */
    eventsOf: (type) => recorded.filter((event) => event.type === type),
    async cleanup() {
      await cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

/**
 * @param {import('../../src/services/index.js').Services} services
 * @param {string} [name]
 */
export async function createProject(services, name = "demo") {
  return services.projects.create({ name, sourceKind: "path", source: `/srv/${name}` });
}
