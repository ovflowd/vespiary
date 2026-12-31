import { z } from 'zod';

import { isPlainObject } from '#config/plain-object.mjs';
import {
  assertSection,
  mergeSection,
  defaultSettings,
  isSettingsSection,
  SECTION_SCHEMAS,
  SETTINGS_SECTIONS,
} from '#config/settings.mjs';
import {
  conflict,
  invalid,
  isVespiaryError,
  VespiaryError,
} from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { dropGoneLeaves } from './check-steps.mjs';
import { capConfirmations } from './confirmation-cap.mjs';
import { assertGitUser } from './git-addresses.mjs';
import { recordRuleChanges, ruleRevisions } from './landing-revisions.mjs';
import { assertRuleChange, loosensDefaults } from './landing-rules.mjs';
import {
  assertNotNeeded,
  assertWritable,
  markUnreadable,
  STORED_SCHEMAS,
} from './settings-guard.mjs';
import { affectsTargets, validateRouting } from './settings-routing.mjs';
import { storeSecrets } from './settings-secrets.mjs';

/** @import { Settings, SettingsSection } from '#config/types.d.ts' */
/**
 * @import {
 *   SecretsService,
 *   ServiceDeps,
 *   SettingsChange,
 *   SettingsDeps,
 *   SettingsEntry,
 *   SettingsService,
 *   SettingsValidator,
 *   SettingsWriteOptions,
 * } from './types.d.ts'
 */

/**
 * Reads a section from the store, falling back to its defaults. A row
 * written by an older version may miss newer fields: parsing fills their
 * defaults. If it no longer validates at all, defaults are used rather than
 * refusing to start.
 *
 * @param {SettingsDeps} deps - The store and log
 * @param {SettingsSection} section - The section
 * @param {boolean} [replace] - Ignore corrupt queue data on a full replacement
 * @returns {Promise<{ entry: SettingsEntry, old: unknown }>} The section's
 * entry, and the value a change is compared with: as it is stored when it
 * cannot be read, since the defaults shown for it hide what a write replaces
 */
const read = async (deps, section, replace = false) => {
  const schema = STORED_SCHEMAS[section];
  const row = await deps.store.get('SELECT * FROM settings WHERE key = ?', [
    section,
  ]);

  if (!row) {
    const value = schema.parse(undefined);

    return {
      entry: { section, value, version: 0, updatedAt: null, updatedBy: null },
      old: value,
    };
  }

  // Falling back to defaults would silently unprotect stored bases and land
  // on fewer approvals.
  const stored = fromJson(
    row.value,
    ['gitPolicy', 'landing', 'mergeQueue'].includes(section) ? null : {}
  );
  const parsed = schema.safeParse(stored);
  if (!parsed.success) {
    assertNotNeeded(section);
  }
  if (section === 'mergeQueue' && !parsed.success && !replace) {
    throw invalid('Cannot determine protected merge queue bases');
  }

  return {
    entry: {
      section,
      value: parsed.success ? parsed.data : schema.parse(undefined),
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      updatedBy: row.updated_by ?? null,
      ...(parsed.success ? {} : markUnreadable(deps, section)),
    },
    old: parsed.success ? parsed.data : stored,
  };
};

/**
 * Counts a save, here or on another server, before the cache follows it.
 *
 * @param {SettingsDeps} deps - The count
 * @returns {void}
 */
const saved = ({ saves }) => {
  saves.count += 1;
};

/**
 * Keeps what was saved, so that whoever hears of it needs no database. Not if
 * anything else was saved meanwhile, by the count from before: a COMMIT whose
 * answer got lost is heard of after newer ones, and the next read asks.
 *
 * @param {SettingsDeps} deps - The cache and the count
 * @param {number} count - The count when these were written
 * @param {SettingsEntry[]} entries - The new entries of one save
 * @returns {void}
 */
const remember = (deps, count, entries) => {
  const newest = count === deps.saves.count;
  saved(deps);

  for (const entry of entries) {
    if (newest) {
      deps.cache.set(entry.section, entry);
    } else {
      deps.cache.delete(entry.section);
    }
  }
};

/**
 * Reads a section, through the cache outside transactions; inside one the
 * store is always read, so the transaction sees its own writes. What was read
 * is kept only if nothing was saved meanwhile, by the count of saves: it could
 * be the old value, and would stay there after the new one.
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

  const { count } = deps.saves;
  const { entry } = await read(deps, section);

  if (!inTx && count === deps.saves.count) {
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
 * @param {SettingsDeps} deps - The store, transactor and clock
 * @param {SettingsEntry} current - The entry being replaced
 * @param {{ value: any, by: string | null }} next - The new value, and who
 * wrote it
 * @returns {Promise<SettingsEntry>} The new entry
 */
const persist = async (deps, current, { value, by }) => {
  const { store, tx, clock } = deps;
  const { section } = current;
  const now = clock.now();
  const version = current.version + 1;
  // A row of version 0 holds the default of a new installation.
  const [sql, params] =
    current.version === 0
      ? [
          `INSERT INTO settings (key, value, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, version = excluded.version,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by
             WHERE settings.version = 0`,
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
 * @returns {Promise<{current: SettingsEntry, old: unknown, value: any}>} The proposed change
 */
const prepare = async (deps, section, patch, options) => {
  if (!options.replace && !isPlainObject(patch)) {
    throw invalid(`settings patch for ${section} must be an object`);
  }

  const { entry: current, old } = await read(deps, section, options.replace);

  assertWritable(current, patch, options);

  const merged = options.replace
    ? structuredClone(patch)
    : mergeSection(section, current.value, patch);

  await storeSecrets(deps.secretsService, section, {
    previous: current.value,
    next: merged,
  });

  return { current, old, value: parseSection(section, merged) };
};

/** @param {SettingsSection} section - About to be written
 * @returns {boolean} Whether no other write may run beside it: one of the queue
 * also writes projects */
const writesBeside = section =>
  affectsTargets(section) || section === 'mergeQueue';

/**
 * What a saved section also changes elsewhere.
 *
 * @param {SettingsDeps} deps - Inside the write
 * @param {SettingsEntry} current - The section as it was
 * @param {{ value: any, version: number }} saved - As it is now
 */
const changeWith = async (deps, current, { value, version }) => {
  if (current.section === 'mergeQueue') {
    await dropGoneLeaves(deps, value);
  }
  if (current.section === 'swarm') {
    await recordRuleChanges(deps, current.value, value, version);
  }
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
    await assertGitUser(deps, change, options.person);
  }
  await options.check?.(
    changes.map(({ current, old, value }) => ({
      section: current.section,
      before: old,
      after: value,
    }))
  );
  for (const { current, value } of changes) {
    if (current.section === 'landing') {
      const before = /** @type {Settings['landing']} */ (current.value);
      await assertRuleChange(deps, {
        before,
        after: value,
        loosens: loosensDefaults(before, value),
        confirm: options.confirmLoosening,
      });
    }
  }

  const { count } = deps.saves;
  /** @type {SettingsEntry[]} */
  const entries = [];
  deps.tx.onCommit(() => remember(deps, count, entries));
  for (const { current, value } of changes) {
    const entry = await persist(deps, current, {
      value,
      by: options.by ?? null,
    });
    await changeWith(deps, current, { value, version: entry.version });
    await capConfirmations(deps, current, entry);
    entries.push(entry);
  }
  return entries;
};

/**
 * What a write would change, without writing it, to ask for a passkey before
 * anything has happened. The write checks again for itself.
 *
 * @param {SettingsDeps} deps - The store and cache
 * @param {string} section - The section
 * @param {unknown} patch - The merge patch, or the whole value with
 * `replace`
 * @param {{ replace?: boolean }} [options] - Whether it replaces the section
 * @returns {Promise<SettingsChange>} The section as it is and as it would be
 */
const preview = async (deps, section, patch, { replace = false } = {}) => {
  const name = assertSection(section);
  const { entry: current, old } = await read(deps, name, replace);

  assertWritable(current, patch, { replace });

  const next = replace ? patch : mergeSection(name, current.value, patch);

  return {
    section: name,
    before: old,
    after: parseSection(name, structuredClone(next)),
  };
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
 * and is replaced by a ref; a secret made for the section is deleted once
 * nothing uses it.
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
    { serializable: writesBeside(name) }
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
    { serializable: names.some(writesBeside) }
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
  const row = await store.get(
    'SELECT version FROM settings WHERE key = ? AND version > 0',
    [assertSection(section)]
  );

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
const invalidate = deps => {
  saved(deps);
  deps.cache.clear();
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
    saves: { count: 0 },
    validators: new Set(),
    warned: new Set(),
  };

  deps.events.on('settings.changed', event => {
    const { section } = event.data;

    if (
      event.remote &&
      typeof section === 'string' &&
      isSettingsSection(section)
    ) {
      saved(settingsDeps);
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
      preview,
      isWritten,
      ruleRevisions,
      registerValidator,
      invalidate,
    }),
    defaults: defaultSettings,
  });
};
