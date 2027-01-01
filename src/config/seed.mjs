import { isAbsolute } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { getAt, setAt } from '#core/value-path.mjs';
import { TYPED_CHAT } from '#services/chat-removal.mjs';

import { mergePatch } from './merge-patch.mjs';
import {
  needsPerplexityOn,
  PERPLEXITY_ON,
  selectsPerplexity,
} from './perplexity.mjs';
import { isPlainObject } from './plain-object.mjs';
import { storedProjectReview } from './sections/agents.mjs';
import { isSettingsSection, secretPaths } from './settings.mjs';
import { resolveValueRef } from './value-ref.mjs';

/**
 * @import {
 *   ApplySeedOptions,
 *   SeedReport,
 *   SeedOptions,
 *   SeedAccountOptions,
 *   SeedInput,
 *   SeedServices,
 * } from './types.d.ts'
 */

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
 * @param {SeedOptions} options - The seed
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
 * Whether what the seed writes now runs on Perplexity.
 *
 * @param {SeedServices['projects']} projects - The projects service
 * @param {Pick<ApplySeedOptions, 'seed' | 'force'>} options - The seed, and
 * whether to overwrite
 * @param {Record<string, unknown>} patches - The sections about to be written
 * @returns {Promise<boolean>} True for a role or a project that is new
 */
const choosesPerplexity = async (projects, { seed, force }, patches) => {
  if (Object.values(patches).some(selectsPerplexity)) {
    return true;
  }
  for (const { name, providerOverrides } of seed.projects ?? []) {
    if (selectsPerplexity(storedProjectReview(providerOverrides))) {
      const existing = await projects.find(String(name ?? ''));
      if (force || !existing) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Turns Perplexity on together with the first role that uses it, unless the
 * seed says otherwise: a provider that is off refuses every job.
 *
 * @param {SeedServices} services - The services
 * @param {Pick<ApplySeedOptions, 'seed' | 'force'>} options - The seed, and
 * whether to overwrite
 * @param {Record<string, any>} patches - The sections about to be written,
 * changed in place
 */
const turnPerplexityOn = async ({ settings, projects }, options, patches) => {
  const { providers } = /** @type {Record<string, any>} */ (
    options.seed.settings ?? {}
  );
  const chosen = await choosesPerplexity(projects, options, patches);
  if (!chosen || providers?.perplexity?.enabled !== undefined) {
    return;
  }
  const written = await settings.isWritten('providers');
  const optIn = await needsPerplexityOn(
    settings,
    options.force || !written || Boolean(patches.providers)
  );
  if (optIn) {
    patches.providers = mergePatch(patches.providers ?? {}, PERPLEXITY_ON);
  }
};

/**
 * Writes the seed's settings sections that were never written (all of them
 * with `force`).
 *
 * @param {SeedServices} services - The services
 * @param {Required<Omit<ApplySeedOptions, 'services' | 'checkFolder'>>} options - The seed,
 * whether to overwrite, the environment and the author
 * @returns {Promise<string[]>} The sections written
 */
const seedSettings = async (services, { seed, force, env, by }) => {
  const { settings } = services;
  /** @type {Record<string, unknown>} */
  const patches = {};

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

    patches[section] = resolved;
  }

  await turnPerplexityOn(services, { seed, force }, patches);
  const written = Object.keys(patches);
  if (written.length) {
    await settings.updateMany(patches, { by });
  }
  return written;
};

/**
 * @param {SeedServices['projects']} projects - The projects service
 * @param {SeedInput} input - The seed record
 * @param {any} existing - The project it updates, if there is one
 * @returns {ReturnType<SeedServices['projects']['create']>} As stored
 */
const writeProject = (projects, input, existing) => {
  if (!existing) {
    return projects.create(/** @type {any} */ (input));
  }

  const { name: _name, sourceKind: _sourceKind, ...patch } = input;

  return projects.update(existing.id, /** @type {any} */ (patch));
};

/**
 * Seeds projects by name; an update keeps the name and source kind.
 *
 * @param {SeedServices['projects']} projects - The projects service
 * @param {SeedOptions} options - The seed
 * projects, and whether to overwrite
 * @param {ApplySeedOptions['checkFolder']} checkFolder - Refuses a local folder
 * @returns {Promise<string[]>} The project names seeded
 */
const seedProjects = (projects, options, checkFolder) =>
  seedEach(
    options,
    async raw => {
      const name = String(raw.name ?? '');
      if (
        ![undefined, false].includes(
          /** @type {any} */ (raw).orchestratorApproves
        )
      ) {
        throw invalid(
          `seed: projects.${name}.orchestratorApproves can only be false; an owner turns it on from the dashboard`
        );
      }
      const existing = await projects.find(name);
      const input = { ...raw };
      if (raw.providerOverrides !== undefined) {
        input.providerOverrides = storedProjectReview(raw.providerOverrides);
      }
      return { name, existing, input };
    },
    async ({ orchestratorApproves: on, ...input }, existing) => {
      const { sourceKind, source } = /** @type {any} */ (existing ?? input);
      const next = /** @type {any} */ (input).source;

      // A project keeps the folder it already has.
      if (
        sourceKind === 'path' &&
        typeof next === 'string' &&
        isAbsolute(next) &&
        (!existing || next !== source)
      ) {
        await checkFolder?.(next);
      }

      const project = await writeProject(projects, input, existing);
      if (on === false) {
        await projects.setOrchestratorApproval(project.id, { on: false });
      }
    }
  );

/**
 * Updates a seeded person. One who can sign in links their own chat accounts,
 * so ids the seed would type onto them are left out, and the rest is written.
 *
 * @param {SeedServices['people']} people - The people service
 * @param {string} id - The person
 * @param {SeedInput} patch - What the seed says of them
 * @returns {Promise<boolean>} Whether the chat ids were left out
 */
const updateUntyped = async (people, id, patch) => {
  try {
    await people.update(id, /** @type {any} */ (patch));

    return false;
  } catch (error) {
    if (/** @type {any} */ (error).details?.reason !== TYPED_CHAT) {
      throw error;
    }

    const { identities: _typed, ...rest } = patch;

    await people.update(id, /** @type {any} */ (rest));

    return true;
  }
};

/**
 * Seeds people by name; an update keeps the name.
 *
 * @param {SeedServices['people']} people - The people service
 * @param {SeedOptions} options - The seed people,
 * and whether to overwrite
 * @returns {Promise<{ names: string[], untyped: string[] }>} The names seeded,
 * and those whose chat ids were left out
 */
const seedPeople = async (people, options) => {
  const everyone = await people.list();
  /** @type {string[]} */
  const untyped = [];
  const names = await seedEach(
    options,
    async input => {
      const name = String(input.name ?? '');
      const existing = everyone.find(person => person.name === name);

      return { name, existing, input };
    },
    async (input, existing) => {
      if (!existing) {
        await people.create(/** @type {any} */ (input));

        return;
      }

      const { name, ...patch } = input;
      const left = await updateUntyped(people, existing.id, patch);

      if (left) {
        untyped.push(String(name));
      }
    }
  );

  return { names, untyped };
};

/**
 * Seeds accounts by provider and label, resolving `env:`/`file:` secrets; an
 * update keeps the provider, auth kind and label.
 *
 * @param {SeedServices['accounts']} accounts - The accounts service
 * @param {SeedAccountOptions} options - The seed accounts, whether to overwrite, and the environment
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
  checkFolder,
}) => {
  const settings = await seedSettings(services, {
    seed,
    force,
    env,
    by,
  });
  const projects = await seedProjects(
    services.projects,
    { inputs: seed.projects ?? [], force },
    checkFolder
  );
  const people = await seedPeople(services.people, {
    inputs: seed.people ?? [],
    force,
  });
  const accounts = await seedAccounts(services.accounts, {
    inputs: seed.accounts ?? [],
    force,
    env,
  });

  return {
    settings,
    projects,
    people: people.names,
    accounts,
    ...(people.untyped.length > 0 && {
      chatAccountsLeftOut: people.untyped,
    }),
  };
};
