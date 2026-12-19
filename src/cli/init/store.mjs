import { createClock } from '#core/clock.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { recordTerms } from '#integrations/terms.mjs';
import { createServices } from '#services/index.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';
import { settingsConnections } from '#web/lib/terms.mjs';

import { createApiServices } from '../api-services.mjs';
import { createClient } from '../client.mjs';
import { pendingConnections } from '../terms.mjs';
import { requestSetupCode } from './daemon.mjs';
import { seedAccounts, seedAll } from './seed.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Paths } from '#core/types.d.ts' */
/** @import { InitInput, InitReport, SeedOutcome } from '../types.d.ts' */

/**
 * @typedef {object} DataOutcome
 * @property {InitReport['via']} via - How the data was reached
 * @property {string[]} migrations - Migrations applied to the store
 * @property {SeedOutcome} seed - What seeding did
 * @property {InitReport['setupCode']} setupCode - A fresh dashboard setup code
 * @property {import('../terms.mjs').PendingReview[]} pending - Connections needing review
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
    pending: [],
  };

  const client = createClient({ kind: 'socket', socket: config.socket });
  const services = createApiServices(client, input.reviews, {
    bootstrap: true,
  });

  if (satellite) {
    outcome.seed = await seedAccounts(services, input, env);
  } else {
    outcome.seed = await seedAll(services, input, env);
    const code = await requestSetupCode(client);
    outcome.setupCompleted = code.completed;
    if (!code.completed) {
      outcome.setupCode = { code: code.code, expiresAt: code.expiresAt };
    }
  }

  outcome.pending = await pendingConnections(client);

  return outcome;
};

/**
 * Migrates the store and seeds it directly: everything, or on a satellite its
 * accounts alone.
 *
 * @param
 * {DataContext & { masterKey: Parameters<typeof createSecrets>[0], paths: Paths, nodeId: string }}
 * context - The init context, the master key, the home's paths and the node id
 * @returns {Promise<DataOutcome>} What seeding did
 */
export const seedThroughStore = async context => {
  const { input, config, env, satellite, onStep } = context;

  onStep(`migrating the ${config.store.driver} store`);

  const log = createLogger({ level: 'silent' });
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    log,
  });

  try {
    const migrations = await migrate(store);
    /** @type {DataOutcome} */
    const outcome = {
      via: 'store',
      migrations,
      seed: nothingSeeded(),
      setupCode: null,
      setupCompleted: false,
      pending: [],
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

    if (satellite) {
      onStep('seeding accounts');
      outcome.seed = await seedAccounts(services, input, env);
    } else {
      onStep('seeding settings, projects, people and accounts');
      outcome.seed = await seedAll(services, input, env);
    }

    await saveReviews(services, input, outcome.seed);
    try {
      outcome.pending = await pendingReviews(services);
    } catch {
      // A reminder must never change the install result.
    }
    if (satellite) {
      return outcome;
    }
    const state = await services.webSessions.setupState();

    outcome.setupCompleted = state.completed;

    return outcome;
  } finally {
    await store.close();
  }
};

/** @param {import('#services/types.d.ts').Services} services - Local services
 * @param {InitInput} input - Reviewed connections
 * @param {SeedOutcome} written - Only record consent for entries applied on this run
 */
const saveReviews = async (services, input, written) => {
  if (!input.reviews?.size) {
    return;
  }
  const seed = input.file?.bootstrap.seed;
  const settings = Object.entries(seed?.settings ?? {}).filter(([key]) =>
    written.seeded.settings.includes(key)
  );
  const flags = Object.entries(input).filter(([key]) =>
    written.settings.includes(key)
  );
  const entries = [
    ...settingsConnections(Object.fromEntries(settings)),
    ...settingsConnections(Object.fromEntries(flags)),
  ];
  if (written.settings.includes('messaging')) {
    for (const channel of input.channels) {
      entries.push({ kind: channel.platform, ref: channel.id });
    }
  }
  const accounts = await services.accounts.list();
  for (const { id, provider, label } of accounts) {
    if (written.seeded.accounts.includes(`${provider}/${label}`)) {
      entries.push({ kind: provider, ref: id });
    }
  }
  for (const { kind, ref } of entries) {
    const review = input.reviews?.get(kind);
    if (review?.accepted) {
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
