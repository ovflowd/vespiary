import { bootstrapFileSchema } from '#config/bootstrap-schema.mjs';
import { PERPLEXITY_ON } from '#config/perplexity.mjs';
import { applySeed } from '#config/seed.mjs';
import { SETTINGS_SECTIONS } from '#config/settings.mjs';
import { sameJson } from '#core/same-json.mjs';

import { applySettingFlags } from './setting-flags.mjs';

/** @import { ApplySeedOptions, SeedReport } from '#config/types.d.ts' */
/** @import { ApiServices, InitInput, SeedOutcome } from '../types.d.ts' */

/** @typedef {ApplySeedOptions['checkFolder']} CheckFolder */

/**
 * @typedef {object} EntitySeed
 * @property {Record<string, unknown>[]} projects - Project seed entries
 * @property {Record<string, unknown>[]} people - Person seed entries
 * @property {Record<string, unknown>[]} accounts - Account seed entries
 */

/**
 * Whether a seed entry asks for something other than what is stored (secrets
 * are never compared: they are stored encrypted).
 *
 * @param {Record<string, unknown>} input - The seed entry
 * @param {object} existing - The stored entity
 * @returns {boolean} True when a field differs
 */
const differs = (input, existing) => {
  const stored = /** @type {Record<string, unknown>} */ (existing);

  return Object.entries(input).some(
    ([key, value]) => key !== 'secret' && !sameJson(value, stored[key])
  );
};

/**
 * Existing projects, people and accounts whose seed entry asks for something
 * else: without `force` the seed leaves them alone, and init has to say so
 * instead of reporting success.
 *
 * @param {ApiServices} services - The services
 * @param {EntitySeed} seed - The entities to seed
 * @returns {Promise<string[]>} What was left as it is
 */
const keptEntities = async (services, seed) => {
  /** @type {string[]} */
  const kept = [];

  for (const project of seed.projects) {
    const existing = await services.projects.find(String(project.name));

    if (existing && differs(project, existing)) {
      kept.push(`project ${project.name}`);
    }
  }

  const people = await services.people.list();

  for (const person of seed.people) {
    const existing = people.find(candidate => candidate.name === person.name);

    if (existing && differs(person, existing)) {
      kept.push(`person ${person.name}`);
    }
  }

  const accounts = await services.accounts.list();

  for (const account of seed.accounts) {
    const existing = accounts.find(
      candidate =>
        candidate.provider === account.provider &&
        candidate.label === account.label
    );

    if (existing && differs(account, existing)) {
      kept.push(`account ${account.provider}/${account.label}`);
    }
  }

  return kept;
};

/**
 * The settings sections nobody has written yet.
 *
 * @param {ApiServices} services - The services
 * @returns {Promise<Set<string>>} The unwritten sections
 */
const freshSections = async services => {
  /** @type {Set<string>} */
  const fresh = new Set();

  for (const section of SETTINGS_SECTIONS) {
    const written = await services.settings.isWritten(section);

    if (!written) {
      fresh.add(section);
    }
  }

  return fresh;
};

/**
 * The flags' entities, with the init file's owner added unless a person of
 * that name is already given.
 *
 * @param {InitInput} input - The init input
 * @returns {EntitySeed} The entities to seed from the flags
 */
const flagEntities = input => {
  const owner = input.file?.init.owner;
  const named = input.people.some(person => person.name === owner?.name);
  const people =
    owner && !named
      ? [
          ...input.people,
          {
            name: owner.name,
            roles: ['owner'],
            identities: owner.identities ?? {},
          },
        ]
      : input.people;

  return { projects: input.projects, people, accounts: input.accounts };
};

/**
 * Applies one seed, noting first (without `force`) which existing entities it
 * will leave alone.
 *
 * @param {ApiServices} services - The services
 * @param
 * {{ seed: any, input: InitInput, env: NodeJS.ProcessEnv, checkFolder?: CheckFolder }}
 * options - The seed, the init input (for `force`), the environment for `env:`
 * refs and, when writing to the store, what refuses a local folder
 * @returns {Promise<{ report: SeedReport, kept: string[] }>} What was seeded,
 * and what was kept
 */
const seedOnce = async (services, { seed, input, env, checkFolder }) => {
  /** @type {string[]} */
  let kept = [];

  if (!input.force) {
    kept = await keptEntities(services, seed);
  }

  const report = await applySeed({
    services,
    seed,
    force: Boolean(input.force),
    env,
    by: 'init',
    checkFolder,
  });

  return { report, kept };
};

/**
 * Adds names to a list, skipping the ones already in it.
 *
 * @param {string[]} target - The list, changed in place
 * @param {string[]} names - The names to add
 * @returns {void}
 */
const addMissing = (target, names) => {
  for (const name of names) {
    if (!target.includes(name)) {
      target.push(name);
    }
  }
};

/**
 * A whole seed, unchanged.
 *
 * @param {EntitySeed & { settings: object }} seed - The seed
 * @returns {EntitySeed & { settings: object }} The same seed
 */
const everything = seed => seed;

/**
 * A seed with nothing but its accounts: a satellite keeps its own provider
 * accounts and takes everything else from the primary.
 *
 * @param {EntitySeed & { settings: object }} seed - The full seed
 * @returns {EntitySeed & { settings: object }} The seed's accounts alone
 */
const accountsOnly = seed => ({
  settings: {},
  projects: [],
  people: [],
  accounts: seed.accounts,
});

/**
 * @param {SeedReport} report - One seed's
 * @returns {Partial<SeedReport>} Whose chat ids it left out, when anybody's
 */
const leftOut = ({ chatAccountsLeftOut }) =>
  chatAccountsLeftOut ? { chatAccountsLeftOut } : {};

/**
 * Seeds the init file's `seed:`, then the flags' entities, each narrowed by
 * `select`.
 *
 * @param {ApiServices} services - The services
 * @param
 * {{ input: InitInput, env: NodeJS.ProcessEnv, select: (seed: EntitySeed & { settings: object }) => EntitySeed & { settings: object }, checkFolder?: CheckFolder }}
 * options - The init input, the environment for `env:` refs, what of each seed
 * to apply and what refuses a local folder
 * @returns {Promise<{ seeded: SeedReport, kept: string[] }>} What was seeded
 * and what was kept
 */
const seedEntries = async (services, { input, env, select, checkFolder }) => {
  /** @type {SeedReport} */
  const seeded = { settings: [], projects: [], people: [], accounts: [] };
  const sections =
    /** @type {('settings' | 'projects' | 'people' | 'accounts')[]} */ (
      Object.keys(seeded)
    );
  /** @type {string[]} */
  const kept = [];
  const fileSeed = input.file?.bootstrap.seed;

  if (fileSeed) {
    const seed = select(bootstrapFileSchema.shape.seed.parse(fileSeed));
    const file = await seedOnce(services, { seed, input, env, checkFolder });

    kept.push(...file.kept);
    Object.assign(seeded, leftOut(file.report));

    for (const key of sections) {
      seeded[key].push(...file.report[key]);
    }
  }

  const seed = select({ settings: {}, ...flagEntities(input) });
  for (const project of seed.projects) {
    if (project.sourceKind === 'git') {
      const existing = await services.projects.find(String(project.name));
      if (!existing) {
        project.autoPush = true;
      }
    }
  }
  const flags = await seedOnce(services, { seed, input, env, checkFolder });

  addMissing(kept, flags.kept);

  for (const key of sections) {
    addMissing(seeded[key], flags.report[key]);
  }

  Object.assign(seeded, leftOut(flags.report));

  return { seeded, kept };
};

/**
 * Seeds data in order: the init file's `seed:`, then the flags. Both only
 * fill what does not exist yet unless `force`, so re-running init never
 * undoes changes made later from the dashboard or the CLI.
 *
 * @param {ApiServices} services - The services
 * @param {InitInput} input - The init input
 * @param {NodeJS.ProcessEnv} env - The environment for `env:` refs
 * @param {CheckFolder} [checkFolder] - Refuses a local folder, when writing to
 * the store: the daemon checks its own
 * @returns {Promise<SeedOutcome>} What was seeded, changed and kept
 */
export const seedAll = async (services, input, env, checkFolder) => {
  const fresh = await freshSections(services);
  const { seeded, kept } = await seedEntries(services, {
    input,
    env,
    select: everything,
    checkFolder,
  });
  const settings = await applySettingFlags(services, input, fresh);

  return {
    seeded,
    settings: settings.changed,
    kept: [...kept, ...settings.kept],
  };
};

/**
 * Seeds a satellite, which keeps only its provider accounts locally: its
 * executor picks accounts from its own store, and the primary keeps the rest.
 *
 * @param {ApiServices} services - The satellite's services
 * @param {InitInput} input - The init input
 * @param {NodeJS.ProcessEnv} env - The environment for `env:` refs
 * @returns {Promise<SeedOutcome>} The accounts seeded and kept
 */
export const seedAccounts = async (services, input, env) => {
  const { seeded, kept } = await seedEntries(services, {
    input,
    env,
    select: accountsOnly,
  });

  // Its settings have no roles that could turn a provider on, so the key does.
  if (seeded.accounts.some(name => name.startsWith('perplexity/'))) {
    await services.settings.updateMany(
      { providers: PERPLEXITY_ON },
      { by: 'init' }
    );
    return { seeded, settings: ['providers'], kept };
  }

  return { seeded, settings: [], kept };
};
