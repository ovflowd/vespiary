import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';

import { createManualClock } from './clock.mjs';
import { TEST_KEY, TEST_NODE_ID } from './constants.mjs';
import { createTestStore } from './stores.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { TestServices, TestServicesOptions } from '#test/types.d.ts' */

export { TEST_KEY };

/**
 * Creates the services over a fresh store with a manual clock, a silent logger
 * unless one is given, and a recorder of every event.
 *
 * @param {TestServicesOptions} [options] - Store, node and service options
 * @returns {Promise<TestServices>} The services and their collaborators,
 * disposable with `await using`
 */
export const createTestServices = async (options = {}) => {
  const testStore = await createTestStore(options.driver ?? 'sqlite', {
    migrate: options.migrate,
  });
  const home = await mkdtemp(join(tmpdir(), 'vespiary-home-'));
  const { store } = testStore;
  const clock = createManualClock();
  const events = createEventBus();
  /** @type {VespiaryEvent[]} */
  const recorded = [];
  events.on('*', event => recorded.push(event));
  const paths = createPaths(home);
  const nodeId = options.nodeId ?? TEST_NODE_ID;

  const services = createServices({
    store,
    events,
    log: options.log ?? createLogger({ level: 'silent' }),
    clock,
    secrets: createSecrets(TEST_KEY),
    paths,
    nodeId,
    queue: options.queue,
    issueProvider: options.issueProvider,
    approvals: options.approvals,
  });

  /**
   * Closes the store and deletes the temp home.
   *
   * @returns {Promise<void>}
   */
  const cleanup = async () => {
    await testStore.cleanup();
    // The process of a stopped job may still write its last file.
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  };

  return {
    services,
    store,
    storePath: testStore.path,
    clock,
    events,
    recorded,
    paths,
    nodeId,
    eventsOf: type => recorded.filter(event => event.type === type),
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
};

/**
 * Adds an owner under an id of the test's choice, for fixtures that approve or
 * give a standing approval as `person:<id>`. Adding them twice is one person.
 *
 * @param {TestServices} t - The services
 * @param {string} id - Id and name of the person
 * @returns {Promise<void>}
 */
export const addOwner = async (t, id) => {
  await t.store.run(
    'INSERT INTO people (id, name, roles, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [id, id, '["owner"]', t.clock.now()]
  );
};

/**
 * Gives a person a passkey, as an approval on the dashboard is confirmed with.
 *
 * @param {Services} services - The services
 * @param {string} personId - Whose it is
 * @returns {Promise<string>} Its id, the same one each time
 */
export const addPasskey = async ({ webSessions }, personId) => {
  const id = `key-${personId}`;
  const held = await webSessions.listCredentials();
  if (!held.some(key => key.id === id)) {
    await webSessions.addCredential({
      id,
      userLabel: 'Laptop',
      personId,
      publicKey: Buffer.from('key'),
    });
  }
  return id;
};

/**
 * The services of an upgraded installation, where approvals of people who had a
 * part in the work do not count. An empty test store is a new one.
 *
 * @param {Parameters<typeof createTestServices>[0]} [options] - Service overrides
 * @returns {ReturnType<typeof createTestServices>} The services
 */
export const createUpgradedServices = async options => {
  const t = await createTestServices(options);
  await t.services.settings.update('landing', { countOwnApprovals: false });
  return t;
};

/**
 * Creates a path-backed project, the minimum most job tests need.
 *
 * @param {Services} services - The services to create it with
 * @param {string} [name] - Project name, `demo` by default
 * @returns {ReturnType<Services['projects']['create']>} The created project
 */
export const createProject = (services, name = 'demo') =>
  services.projects.create({
    name,
    sourceKind: 'path',
    source: `/srv/${name}`,
  });
