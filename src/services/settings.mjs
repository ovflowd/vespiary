import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { storedMergeQueue } from '#config/sections/merge-queue.mjs';
import {
  assertSection,
  defaultSettings,
  isSettingsSection,
  secretPaths,
  SECTION_SCHEMAS,
  SETTINGS_SECTIONS,
} from '#config/settings.mjs';
import { isPlainObject, mergePatch } from '#config/utils.mjs';
import {
  conflict,
  invalid,
  isVespiaryError,
  VespiaryError,
} from '#core/errors.mjs';
import { getAt, setAt } from '#core/value-path.mjs';

import { validateTargets } from './queue/model.mjs';
import { isSecretRef, refToId } from './secrets.mjs';
import { bindOperations, fromJson, toJson } from './utils.mjs';

/** @import { Settings, SettingsSection } from '#config/types.d.ts' */
/**
 * @import {
 *   SecretsService,
 *   ServiceDeps,
 *   SettingsDeps,
 *   SettingsEntry,
 *   SettingsService,
 *   SettingsValidator,
 *   SettingsWriteOptions,
 * } from './types.d.ts'
 */

/**
 * The secret refs a section's value points to.
 *
 * @param {SettingsSection} section - The section
 * @param {any} value - The section's value
 * @returns {Set<string>} The refs
 */
const collectRefs = (section, value) =>
  new Set(
    secretPaths(section, value)
      .map(path => getAt(value, path))
      .filter(isSecretRef)
  );

/**
 * Reads a section from the store, falling back to its defaults. A row
 * written by an older version may miss newer fields: parsing fills their
 * defaults. If it no longer validates at all, defaults are used rather than
 * refusing to start.
 *
 * @param {SettingsDeps} deps - The store
 * @param {SettingsSection} section - The section
 * @param {boolean} [replace] - Ignore corrupt queue data on a full replacement
 * @returns {Promise<SettingsEntry>} The section's entry
 */
const read = async ({ store }, section, replace = false) => {
  const schema =
    section === 'mergeQueue' ? storedMergeQueue : SECTION_SCHEMAS[section];
  const row = await store.get('SELECT * FROM settings WHERE key = ?', [
    section,
  ]);

  if (!row) {
    return {
      section,
      value: schema.parse(undefined),
      version: 0,
      updatedAt: null,
      updatedBy: null,
    };
  }

  // Falling back to an empty list would silently unprotect stored bases.
  const stored = fromJson(
    row.value,
    ['gitPolicy', 'mergeQueue'].includes(section) ? null : {}
  );
  const parsed = schema.safeParse(stored);
  if (section === 'gitPolicy' && !parsed.success) {
    throw invalid('Cannot determine Git policy');
  }
  if (section === 'mergeQueue' && !parsed.success && !replace) {
    throw invalid('Cannot determine protected merge queue bases');
  }

  return {
    section,
    value: parsed.success ? parsed.data : schema.parse(undefined),
    version: Number(row.version),
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by ?? null,
  };
};

/**
 * Reads a section, through the cache outside transactions; inside one the
 * store is always read, so the transaction sees its own writes.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @param {SettingsSection} section - The section
 * @returns {Promise<SettingsEntry>} The section's entry
 */
const load = async (deps, section) => {
  const inTx = deps.store.inTx();
  const cached = inTx ? undefined : deps.cache.get(section);

  if (cached) {
    return cached;
  }

  const entry = await read(deps, section);

  if (!inTx) {
    deps.cache.set(section, entry);
  }

  return entry;
};

/**
 * Reads every section.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @param {Set<SettingsSection>} [skip] - Sections supplied by the writer
 * @returns {Promise<Settings>} The settings
 */
const loadAll = async (deps, skip) => {
  const all = /** @type {any} */ ({});

  for (const section of SETTINGS_SECTIONS) {
    if (skip?.has(section)) {
      continue;
    }
    const entry = await load(deps, section);

    all[section] = entry.value;
  }

  return all;
};

/**
 * Moves plaintext in a section's secret fields to the secrets table,
 * replacing it with a ref, checks that refs exist, and deletes the refs the
 * previous value used that the next one does not.
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {SettingsSection} section - The section
 * @param {{ previous: any, next: any }} values - The stored value and the
 * value being written, which is changed in place
 * @returns {Promise<void>}
 */
const storeSecrets = async (secrets, section, { previous, next }) => {
  for (const path of secretPaths(section, next)) {
    const item = getAt(next, path);

    if (typeof item !== 'string' || item === '') {
      continue;
    }

    if (isSecretRef(item)) {
      await secrets.get(refToId(item));
      continue;
    }

    const ref = await secrets.toRef(item, {
      kind: `settings.${section}`,
      label: path.join('.'),
    });

    setAt(next, path, ref);
  }

  const keep = collectRefs(section, next);

  for (const ref of collectRefs(section, previous)) {
    if (!keep.has(ref)) {
      try {
        await secrets.remove(refToId(ref));
      } catch {
        // Already gone: nothing left to clean up.
      }
    }
  }
};

/**
 * Validates a section's new value against its schema.
 *
 * @param {SettingsSection} section - The section
 * @param {unknown} value - The merged value
 * @returns {any} The parsed value, with defaults filled in
 */
const parseSection = (section, value) => {
  const result = SECTION_SCHEMAS[section].safeParse(value);

  if (result.success) {
    return result.data;
  }

  throw new VespiaryError(
    'E_INVALID',
    `invalid ${section} settings: ${z.prettifyError(result.error)}`,
    {
      details: result.error.issues.map(issue => ({
        path: [section, ...issue.path.map(String)],
        message: issue.message,
      })),
    }
  );
};

/**
 * Sections whose writes must serialize with project model changes.
 * @param {SettingsSection} section - The section being written
 * @returns {boolean} Whether the section affects job targets
 */
const affectsTargets = section =>
  section === 'swarm' || section === 'providers';

/**
 * Validates inherited targets against the complete settings write.
 *
 * @param {SettingsDeps} deps - The store
 * @param {Settings} original - Stored settings
 * @param {Settings} proposed - Proposed settings
 */
const validateRouting = async (deps, original, proposed) => {
  // Resume must check legacy fallback choices before scheduling new jobs.
  const previous =
    !original.swarm.maxConcurrentJobs && proposed.swarm.maxConcurrentJobs
      ? { ...original, swarm: { ...original.swarm, fallbacks: [] } }
      : original;
  const keys = /** @type {const} */ ([
    'provider',
    'model',
    'effort',
    'nodeModels',
    'fallbacks',
    'fallbackEfforts',
  ]);
  if (
    keys.every(key =>
      isDeepStrictEqual(previous.swarm[key], proposed.swarm[key])
    ) &&
    isDeepStrictEqual(previous.providers, proposed.providers)
  ) {
    return;
  }
  validateTargets(proposed, {}, previous);
  const projects = await deps.store.all(
    'SELECT provider_overrides FROM projects WHERE provider_overrides IS NOT NULL'
  );
  for (const project of projects) {
    validateTargets(
      proposed,
      fromJson(project.provider_overrides, {}) ?? {},
      previous
    );
  }
};

/**
 * Runs registered validators against the same snapshot for every section.
 *
 * @param {SettingsDeps} deps - The validators
 * @param {{ current: SettingsEntry, value: any }} change - Proposed section
 * @param {Settings} all - Proposed settings
 * @param {Settings} previous - Stored settings
 */
const runValidators = async (deps, { current, value }, all, previous) => {
  for (const validator of deps.validators) {
    let message;

    try {
      message = await validator(current.section, value, all, previous);
    } catch (error) {
      if (isVespiaryError(error)) {
        throw error;
      }

      message = /** @type {Error} */ (error).message;
    }

    if (message) {
      throw invalid(message);
    }
  }
};

/**
 * Stores a section's new value, guarded by its current version.
 *
 * @param {SettingsDeps} deps - The store, transactor, clock and cache
 * @param {SettingsEntry} current - The entry being replaced
 * @param {{ value: any, by: string | null }} next - The new value, and who
 * wrote it
 * @returns {Promise<SettingsEntry>} The new entry
 */
const persist = async ({ store, tx, clock, cache }, current, { value, by }) => {
  const { section } = current;
  const now = clock.now();
  const version = current.version + 1;
  const [sql, params] =
    current.version === 0
      ? [
          `INSERT INTO settings (key, value, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO NOTHING`,
          [section, toJson(value), version, now, by],
        ]
      : [
          'UPDATE settings SET value = ?, version = ?, updated_at = ?, updated_by = ? WHERE key = ? AND version = ?',
          [toJson(value), version, now, by, section, current.version],
        ];
  const written = await store.run(sql, params);

  if (written.changes === 0) {
    throw conflict(`settings section ${section} changed concurrently`);
  }

  /** @type {SettingsEntry} */
  const entry = { section, value, version, updatedAt: now, updatedBy: by };

  tx.onCommit(() => cache.set(section, entry));
  await tx.append(
    'settings.changed',
    { kind: 'settings', id: section },
    { section, version, by }
  );

  return entry;
};

/**
 * Parses a section and prepares its secrets inside the write transaction.
 *
 * @param {SettingsDeps} deps - The store and secrets service
 * @param {SettingsSection} section - The section
 * @param {unknown} patch - The patch
 * @param {SettingsWriteOptions} options - How to apply the patch
 * @returns {Promise<{current: SettingsEntry, value: any}>} The proposed change
 */
const prepare = async (deps, section, patch, options) => {
  if (!options.replace && !isPlainObject(patch)) {
    throw invalid(`settings patch for ${section} must be an object`);
  }

  const current = await read(deps, section, options.replace);
  const { expectedVersion } = options;

  if ((expectedVersion ?? current.version) !== current.version) {
    throw conflict(
      `settings section ${section} changed (version ${current.version}, expected ${expectedVersion})`,
      {
        version: current.version,
        current: { value: current.value, revision: current.version },
      }
    );
  }

  const merged = options.replace
    ? structuredClone(patch)
    : mergePatch(current.value, patch, SECTION_SCHEMAS[section]);

  await storeSecrets(deps.secretsService, section, {
    previous: current.value,
    next: merged,
  });

  return { current, value: parseSection(section, merged) };
};

/**
 * Resolves every patch before running cross-section validation and writing.
 *
 * @param {SettingsDeps} deps - The settings dependencies
 * @param {SettingsSection[]} names - Sections to write, in result order
 * @param {Record<string, unknown>} patches - Patches by section
 * @param {SettingsWriteOptions & {versions?:Record<string,number|null|undefined>}} options - Who writes and how to apply the patches
 * @returns {Promise<SettingsEntry[]>} The new entries
 */
const write = async (deps, names, patches, options) => {
  if (!names.length) {
    return [];
  }
  const changes = [];
  for (const name of names) {
    const expectedVersion = options.versions?.[name] ?? options.expectedVersion;
    const change = await prepare(deps, name, patches[name], {
      ...options,
      expectedVersion,
    });
    changes.push(change);
  }

  const previous = await loadAll(deps, new Set(names));
  const proposed = { ...previous };
  for (const { current, value } of changes) {
    Object.assign(previous, { [current.section]: current.value });
    Object.assign(proposed, { [current.section]: value });
  }

  if (names.some(affectsTargets)) {
    await validateRouting(deps, previous, proposed);
  }
  for (const change of changes) {
    await runValidators(deps, change, proposed, previous);
  }

  const entries = [];
  for (const { current, value } of changes) {
    const entry = await persist(deps, current, {
      value,
      by: options.by ?? null,
    });
    entries.push(entry);
  }
  return entries;
};

/**
 * A copy of one section with its defaults applied, safe to change.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @param {SettingsSection} section - The section
 * @returns {Promise<any>} A copy of its value
 */
const get = async (deps, section) => {
  const entry = await load(deps, assertSection(section));

  return structuredClone(entry.value);
};

/**
 * Reads every section.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @returns {Promise<Settings>} A copy of the settings
 */
const getAll = async deps => {
  const all = await loadAll(deps);

  return structuredClone(all);
};

/**
 * Reads one section with its version and who last wrote it.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @param {string} section - The section
 * @returns {Promise<SettingsEntry>} A copy of its entry
 */
const entry = async (deps, section) => {
  const found = await load(deps, assertSection(section));

  return structuredClone(found);
};

/**
 * Reads every section with its version and who last wrote it.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @returns {Promise<SettingsEntry[]>} Copies of the entries
 */
const entries = async deps => {
  /** @type {SettingsEntry[]} */
  const found = [];

  for (const section of SETTINGS_SECTIONS) {
    const loaded = await load(deps, section);

    found.push(structuredClone(loaded));
  }

  return found;
};

/**
 * Merge-patches one section (arrays replace), validates and stores it, and
 * bumps its version. Plaintext in secret fields moves to the secrets table
 * and is replaced by a ref; refs no longer used are deleted.
 *
 * @param {SettingsDeps} deps - The service's dependencies
 * @param {string} section - The section
 * @param {unknown} patch - The merge patch, or the whole value with
 * `replace`
 * @param {SettingsWriteOptions} [options] - Who writes, the expected
 * version (`E_CONFLICT` on mismatch) and whether to replace
 * @returns {Promise<SettingsEntry>} A copy of the new entry
 */
const update = async (deps, section, patch, options = {}) => {
  const name = assertSection(section);
  const [written] = await deps.tx.run(
    () => write(deps, [name], { [name]: patch }, options),
    { serializable: affectsTargets(name) }
  );

  return structuredClone(written);
};

/**
 * Updates several sections atomically, without a version check.
 *
 * @param {SettingsDeps} deps - The service's dependencies
 * @param {Record<string, unknown>} patches - Patches by section
 * @param {Omit<SettingsWriteOptions, 'expectedVersion'> & {versions?:Record<string,number|null|undefined>}} [options] - Who
 * writes and whether to replace
 * @returns {Promise<SettingsEntry[]>} Copies of the new entries
 */
const updateMany = async (deps, patches, options = {}) => {
  const names = Object.keys(patches).map(assertSection);
  const written = await deps.tx.run(
    () => write(deps, names, patches, options),
    { serializable: names.some(affectsTargets) }
  );

  return structuredClone(written);
};

/**
 * Whether a section was ever written; seeding only fills unwritten ones.
 *
 * @param {SettingsDeps} deps - The store
 * @param {string} section - The section
 * @returns {Promise<boolean>} True once written
 */
const isWritten = async ({ store }, section) => {
  const row = await store.get('SELECT version FROM settings WHERE key = ?', [
    assertSection(section),
  ]);

  return Boolean(row);
};

/**
 * Adds a cross-section validator.
 *
 * @param {SettingsDeps} deps - The validators
 * @param {SettingsValidator} validator - The validator
 * @returns {() => void} Removes the validator again
 */
const registerValidator = ({ validators }, validator) => {
  validators.add(validator);

  return () => {
    validators.delete(validator);
  };
};

/**
 * Drops the in-memory cache, for tests or after an out-of-band change to the
 * store.
 *
 * @param {SettingsDeps} deps - The cache
 * @returns {void}
 */
const invalidate = ({ cache }) => {
  cache.clear();
};

/**
 * Runtime settings, one versioned section per row, cached in memory and
 * invalidated by other nodes' `settings.changed` events.
 *
 * @param {ServiceDeps} deps - The store, transactor, clock and event bus
 * @param {{ secrets: SecretsService }} services - The secrets service
 * @returns {SettingsService} The settings service
 */
export const createSettingsService = (deps, { secrets }) => {
  /** @type {SettingsDeps} */
  const settingsDeps = {
    ...deps,
    secretsService: secrets,
    cache: new Map(),
    validators: new Set(),
  };

  deps.events.on('settings.changed', event => {
    const { section } = event.data;

    if (
      event.remote &&
      typeof section === 'string' &&
      isSettingsSection(section)
    ) {
      settingsDeps.cache.delete(section);
    }
  });

  return /** @type {SettingsService} */ ({
    ...bindOperations(settingsDeps, {
      get,
      getAll,
      entry,
      entries,
      update,
      updateMany,
      isWritten,
      registerValidator,
      invalidate,
    }),
    defaults: defaultSettings,
  });
};
