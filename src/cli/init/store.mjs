import { assertSeparateFolder } from '#api/project-folders.mjs';
import { createClock } from '#core/clock.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { recordTerms } from '#integrations/terms.mjs';
import { createServices } from '#services/index.mjs';
import { markNewStore } from '#services/private-history.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';

import { createApiServices } from '../api-services.mjs';
import { createClient } from '../client.mjs';
import { initConnections } from '../install-reviews.mjs';
import { challenged } from '../terms.mjs';
import { requestSetupCode } from './daemon.mjs';
import { seedAccounts, seedAll } from './seed.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { InitInput, InitReport, SeedOutcome } from '../types.d.ts' */

/**
 * @typedef {object} DataOutcome
 * @property {InitReport['via']} via - How the data was reached
 * @property {string[]} migrations - Migrations applied to the store
 * @property {SeedOutcome} seed - What seeding did
 * @property {InitReport['setupCode']} setupCode - A fresh dashboard setup code
 * @property {InitReport['wizard']} [wizard] - Owner setup progress
 * @property {boolean} setupCompleted - Whether the first passkey exists
 */

/**
 * @typedef {object} DataContext
 * @property {InitInput} input - The init input
 * @property {BootstrapConfig} config - The loaded bootstrap config
 * @property {NodeJS.ProcessEnv} env - The environment for `env:` refs
 * @property {boolean} satellite - Satellites keep only their accounts and take
 * everything else from the primary
 * @property {(text: string) => void} onStep - Reports progress
 */

/**
 * Drops event bus listener errors: nothing listens during init.
 *
 * @returns {void}
 */
const ignoreListenerError = () => {};

/**
 * The outcome of a run that seeds nothing.
 *
 * @returns {SeedOutcome} Empty lists
 */
const nothingSeeded = () => ({
  seeded: { settings: [], projects: [], people: [], accounts: [] },
  settings: [],
  kept: [],
});

/**
 * Seeds through a running daemon, whose settings cache would not see direct
 * store writes, and asks it for a setup code.
 *
 * @param {DataContext} context - The init context
 * @returns {Promise<DataOutcome>} What seeding did
 */
export const seedThroughDaemon = async ({
  input,
  config,
  env,
  satellite,
  onStep,
}) => {
  onStep('daemon is running: applying settings through it');

  /** @type {DataOutcome} */
  const outcome = {
    via: 'daemon',
    migrations: [],
    seed: nothingSeeded(),
    setupCode: null,
    setupCompleted: false,
  };

  const client = createClient({ kind: 'socket', socket: config.socket });
  const services = createApiServices(client, input.reviews);
  for (const { name: kind } of input.installAgents ?? []) {
    const review = input.reviews?.get(kind);
    if (review) {
      const body = await challenged(client, kind, review);
      await client.post('/integrations/terms/install', { kind, ...body });
    }
  }

  if (satellite) {
    outcome.seed = await seedAccounts(services, input, env);

    return outcome;
  }

  outcome.seed = await seedAll(services, input, env);

  const code = await requestSetupCode(client);

  outcome.setupCompleted = code.completed;

  if (code.completed) {
    const state = await client.get('/auth/state');
    outcome.wizard = state.wizard;
  } else {
    outcome.setupCode = { code: code.code, expiresAt: code.expiresAt };
  }

  return outcome;
};

/**
 * Migrates the store and seeds it directly: everything, or on a satellite its
 * accounts alone.
 *
 * @param
 * {DataContext & { masterKey: Parameters<typeof createSecrets>[0], keyCreated?: boolean, paths: Paths, nodeId: string }}
 * context - The init context, the master key and whether init made it, the
 * home's paths and the node id
 * @returns {Promise<DataOutcome>} What seeding did
 */
export const seedThroughStore = async context => {
  const { input, config, env, satellite, onStep } = context;

  onStep(`migrating the ${config.store.driver} store`);

  const log = createLogger({ level: 'silent' });
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    synchronous: config.store.synchronous,
    // A daemon on the same database may keep what this changes.
    announce: true,
    log,
  });

  try {
    const migrations = await migrate(store);
    await markNewStore(store, migrations);
    /** @type {DataOutcome} */
    const outcome = {
      via: 'store',
      migrations,
      seed: nothingSeeded(),
      setupCode: null,
      setupCompleted: false,
    };

    const services = createServices({
      store,
      events: createEventBus({ onError: ignoreListenerError }),
      log,
      clock: createClock(),
      secrets: createSecrets(context.masterKey),
      paths: context.paths,
      nodeId: context.nodeId,
    });

    // The daemon finds the key file in place, and could not tell.
    if (context.keyCreated) {
      await services.privateText.recordNewKey();
    }

    if (satellite) {
      onStep('seeding accounts');
      outcome.seed = await seedAccounts(services, input, env);
      await saveReviews(services, input);
      return outcome;
    }

    onStep('seeding settings, projects, people and accounts');
    // Two servers can be set up at once with one configuration: the second one
    // waits, then finds everything there.
    outcome.seed = await services.people.alone(() =>
      seedAll(services, input, env, source =>
        assertSeparateFolder(config, source)
      )
    );

    await saveReviews(services, input);
    const state = await services.webSessions.setupState();

    outcome.setupCompleted = state.completed;
    outcome.wizard = await services.webSessions.wizardState();

    return outcome;
  } finally {
    await store.close();
  }
};

/** @param {Services} services - Local services
 * @param {InitInput} input - Reviewed installation
 */
const saveReviews = async (services, input) => {
  const accounts = await services.accounts.list();
  const entries = [
    ...(input.installAgents ?? []).map(agent => ({
      kind: agent.name,
      ref: 'install',
    })),
    ...initConnections(input, accounts),
  ];
  for (const { kind, ref } of entries) {
    const review = input.reviews?.get(kind);
    if (ref && review?.accepted) {
      const session = 'local installer';
      const { challengeId } = await services.terms.issue({
        kind,
        version: review.termsVersion,
        session,
      });
      const receipt = /** @type {const} */ ({
        challengeId,
        via: 'socket',
        kind,
        person: session,
        personId: null,
        termsAccepted: true,
        version: review.termsVersion,
      });
      await services.terms.consume(session, [receipt]);
      await recordTerms(services, receipt, ref);
    }
  }
};
