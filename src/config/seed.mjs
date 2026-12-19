import { invalid } from '#core/errors.mjs';
import { getAt, setAt } from '#core/value-path.mjs';
import { MAX_ACCOUNT_WEIGHT } from '#services/constants.mjs';

import { isSettingsSection, secretPaths } from './settings.mjs';
import { isPlainObject } from './utils.mjs';
import { resolveValueRef } from './value-ref.mjs';

/**
 * @import {
 *   ApplySeedOptions,
 *   SeedReport,
 *   SeedServices,
 * } from './types.d.ts'
 */

/** @typedef {Record<string, unknown>} SeedInput */

/**
 * Resolves the `env:`/`file:` references in a settings section's secret
 * fields.
 *
 * @param {string} section - The section name
 * @param {any} value - The section's seed value
 * @param {NodeJS.ProcessEnv} env - The environment `env:` reads
 * @returns {Promise<any>} A copy of `value` with its secrets resolved
 */
const resolveSettingSecrets = async (section, value, env) => {
  const copy = structuredClone(value);

  for (const path of secretPaths(section, copy)) {
    const secret = getAt(copy, path);

    if (typeof secret === 'string') {
      const resolved = await resolveValueRef(secret, env);

      setAt(copy, path, resolved);
    }
  }

  return copy;
};

/**
 * Seeds one kind of record in order: those that exist are skipped unless
 * forced, the rest are created, or updated when they exist.
 *
 * @template T
 * @param {{ inputs: SeedInput[], force: boolean }} options - The seed
 * records, and whether to overwrite existing ones
 * @param {(input: SeedInput) => Promise<{ name: string, existing: T | null
 * | undefined, input: SeedInput }>} lookup - Names a record, finds what
 * exists, and prepares the input
 * @param
 * {(input: SeedInput, existing: T | null | undefined) => Promise<unknown>}
 * write - Creates (no `existing`) or updates the record
 * @returns {Promise<string[]>} The names created or updated
 */
const seedEach = async ({ inputs, force }, lookup, write) => {
  /** @type {string[]} */
  const seeded = [];

  for (const raw of inputs) {
    const { name, existing, input } = await lookup(raw);

    if (existing && !force) {
      continue;
    }

    await write(input, existing);
    seeded.push(name);
  }

  return seeded;
};

/**
 * Writes the seed's settings sections that were never written (all of them
 * with `force`).
 *
 * @param {SeedServices['settings']} settings - The settings service
 * @param {Required<Omit<ApplySeedOptions, 'services'>>} options - The seed,
 * whether to overwrite, the environment and the author
 * @returns {Promise<string[]>} The sections written
 */
const seedSettings = async (settings, { seed, force, env, by }) => {
  /** @type {string[]} */
  const written = [];

  for (const [section, value] of Object.entries(seed.settings ?? {})) {
    if (!isSettingsSection(section)) {
      throw invalid(`seed: unknown settings section ${section}`);
    }

    if (!isPlainObject(value)) {
      throw invalid(`seed: settings.${section} must be a mapping`);
    }

    const exists = await settings.isWritten(section);

    if (exists && !force) {
      continue;
    }

    const resolved = await resolveSettingSecrets(section, value, env);

    await settings.update(section, resolved, { by });
    written.push(section);
  }

  return written;
};

/**
 * Seeds projects by name; an update keeps the name and source kind.
 *
 * @param {SeedServices['projects']} projects - The projects service
 * @param {{ inputs: SeedInput[], force: boolean }} options - The seed
 * projects, and whether to overwrite
 * @returns {Promise<string[]>} The project names seeded
 */
const seedProjects = (projects, options) =>
  seedEach(
    options,
    async input => {
      const name = String(input.name ?? '');
      const existing = await projects.find(name);

      return { name, existing, input };
    },
    (input, existing) => {
      if (!existing) {
        return projects.create(/** @type {any} */ (input));
      }

      const { name: _name, sourceKind: _sourceKind, ...patch } = input;

      return projects.update(existing.id, /** @type {any} */ (patch));
    }
  );

/**
 * Seeds people by name; an update keeps the name.
 *
 * @param {SeedServices['people']} people - The people service
 * @param {{ inputs: SeedInput[], force: boolean }} options - The seed people,
 * and whether to overwrite
 * @returns {Promise<string[]>} The names seeded
 */
const seedPeople = async (people, options) => {
  const everyone = await people.list();

  return seedEach(
    options,
    async input => {
      const name = String(input.name ?? '');
      const existing = everyone.find(person => person.name === name);

      return { name, existing, input };
    },
    (input, existing) => {
      if (!existing) {
        return people.create(/** @type {any} */ (input));
      }

      const { name: _name, ...patch } = input;

      return people.update(existing.id, /** @type {any} */ (patch));
    }
  );
};

/**
 * Seeds accounts by provider and label, resolving `env:`/`file:` secrets; an
 * update keeps the provider, auth kind and label.
 *
 * @param {SeedServices['accounts']} accounts - The accounts service
 * @param {{ inputs: SeedInput[], force: boolean, env: NodeJS.ProcessEnv }}
 * options - The seed accounts, whether to overwrite, and the environment
 * @returns {Promise<string[]>} The `provider/label` of each account seeded
 */
const seedAccounts = async (accounts, { env, ...options }) => {
  const existingAccounts = await accounts.list();

  return seedEach(
    options,
    async raw => {
      const provider = String(raw.provider ?? '');
      const label = String(raw.label ?? '');
      const input = { ...raw };

      // Exports made before the 100-point scale allowed integer weights up to 1000.
      const { weight } = raw;
      if (
        typeof weight === 'number' &&
        Number.isInteger(weight) &&
        weight > MAX_ACCOUNT_WEIGHT &&
        weight <= 1000
      ) {
        input.weight = MAX_ACCOUNT_WEIGHT;
      }

      if (typeof raw.secret === 'string') {
        input.secret = await resolveValueRef(raw.secret, env);
      }

      const existing = existingAccounts.find(
        account => account.provider === provider && account.label === label
      );

      return { name: `${provider}/${label}`, existing, input };
    },
    (input, existing) => {
      if (!existing) {
        return accounts.create(/** @type {any} */ (input));
      }

      const {
        provider: _provider,
        authKind: _authKind,
        label: _label,
        ...patch
      } = input;

      return accounts.update(existing.id, /** @type {any} */ (patch));
    }
  );
};

/**
 * Applies `seed` from the bootstrap config. Without `force` only empty
 * things are filled: settings sections that were never written, and
 * projects, people and accounts that do not exist yet. With `force`
 * (`vespiary config import --force`) seed values overwrite. Secret values
 * may be `env:NAME` or `file:/path`.
 *
 * @param {ApplySeedOptions} options - The services, the seed, whether to
 * overwrite, the environment and the author
 * @returns {Promise<SeedReport>} What was written
 */
export const applySeed = async ({
  services,
  seed,
  force = false,
  env = process.env,
  by = 'seed',
}) => {
  const settings = await seedSettings(services.settings, {
    seed,
    force,
    env,
    by,
  });
  const projects = await seedProjects(services.projects, {
    inputs: seed.projects ?? [],
    force,
  });
  const people = await seedPeople(services.people, {
    inputs: seed.people ?? [],
    force,
  });
  const accounts = await seedAccounts(services.accounts, {
    inputs: seed.accounts ?? [],
    force,
    env,
  });

  return { settings, projects, people, accounts };
};
