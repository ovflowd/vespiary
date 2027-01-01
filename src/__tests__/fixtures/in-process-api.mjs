import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApiServer } from '#api/server.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createDefaultModules } from '#src/modules.mjs';
import { TEST_KEY } from '#test/constants.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import { TestServices, TestServicesOptions } from '#test/types.d.ts' */
/** @import { ApiServer } from '#api/types.d.ts' */

/**
 * The API with every module's routes mounted and no module started, so no
 * orchestrator, agent CLI or chat bot runs. Requests go in through
 * `app.inject`; nothing listens.
 *
 * @param {TestServicesOptions & { env?: Record<string, string> }} [options] -
 * Service overrides, and variables for the config
 * @returns {Promise<{ server: ApiServer } & Pick<TestServices, 'services' | 'store' | 'clock'> & AsyncDisposable>}
 * The server, its services and what they run on, disposable with `await using`
 */
export const buildApi = async options => {
  const home = await mkdtempDisposable(join(tmpdir(), 'vsp-'));
  const config = await loadBootstrapConfig({
    env: { VESPIARY_HOME: home.path, ...options?.env },
  });
  const testServices = await createTestServices(options);
  const ctx = {
    config,
    services: testServices.services,
    events: testServices.events,
    log: createLogger({ level: 'silent' }),
    paths: testServices.paths,
    nodeId: testServices.nodeId,
    secrets: createSecrets(TEST_KEY),
    clock: testServices.clock,
    isLeader: () => true,
    leaderEpoch: () => 1,
    verifyLeader: async () => true,
    url: () => null,
  };
  const server = await createApiServer({
    ctx,
    modules: createDefaultModules(),
  });

  return {
    server,
    services: testServices.services,
    store: testServices.store,
    clock: testServices.clock,
    async [Symbol.asyncDispose]() {
      await server.close();
      await testServices.cleanup();
      await home.remove();
    },
  };
};
