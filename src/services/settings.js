import { z } from "zod";

import {
  assertSection,
  defaultSettings,
  isPlainObject,
  isSettingsSection,
  mergePatch,
  SECTION_SCHEMAS,
  secretPaths,
  SETTINGS_SECTIONS,
} from "../config/settings.js";
import { conflict, invalid, isVespiaryError, VespiaryError } from "../core/errors.js";
import { getAt, setAt } from "../core/value-path.js";
import { isSecretRef, refToId } from "./secrets.js";
import { fromJson, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */
/** @import { Settings, SettingsSection } from '../config/settings.js' */
/** @import { SecretsService } from './secrets.js' */

/**
 * @typedef {object} SettingsEntry
 * @property {SettingsSection} section
 * @property {any} value
 * @property {number} version        0 = never written (defaults)
 * @property {number | null} updatedAt
 * @property {string | null} updatedBy
 */

/**
 * Cross-slice validation hook, e.g. providers refusing a role they cannot fill. Return a message (or throw) to reject.
 * @typedef {(section: SettingsSection, value: any, all: Settings) => string | void | Promise<string | void>} SettingsValidator
 */

/**
 * @param {string} section
 * @param {any} value
 * @returns {Set<string>}
 */
function collectRefs(section, value) {
  const refs = new Set();
  for (const path of secretPaths(section, value)) {
    const item = getAt(value, path);
    if (isSecretRef(item)) refs.add(item);
  }
  return refs;
}

/**
 * @param {ServiceDeps} deps
 * @param {{ secrets: SecretsService }} services
 */
export function createSettingsService({ store, tx, clock, events }, { secrets }) {
  /** @type {Map<SettingsSection, SettingsEntry>} */
  const cache = new Map();
  /** @type {Set<SettingsValidator>} */
  const validators = new Set();

  events.on("settings.changed", (event) => {
    if (event.remote && typeof event.data.section === "string" && isSettingsSection(event.data.section)) {
      cache.delete(event.data.section);
    }
  });

  /**
   * @param {SettingsSection} section
   * @returns {Promise<SettingsEntry>}
   */
  const load = async (section) => {
    if (!store.inTx()) {
      const cached = cache.get(section);
      if (cached) return cached;
    }
    const row = await store.get("SELECT * FROM settings WHERE key = ?", [section]);
    /** @type {SettingsEntry} */
    let entry;
    if (row) {
      const parsed = SECTION_SCHEMAS[section].safeParse(fromJson(row.value, {}));
      entry = {
        section,
        // A row written by an older version may miss newer fields: parsing fills their defaults. If it no longer
        // validates at all, fall back to defaults rather than refusing to start.
        value: parsed.success ? parsed.data : SECTION_SCHEMAS[section].parse(undefined),
        version: Number(row.version),
        updatedAt: Number(row.updated_at),
        updatedBy: row.updated_by ?? null,
      };
    } else {
      entry = {
        section,
        value: SECTION_SCHEMAS[section].parse(undefined),
        version: 0,
        updatedAt: null,
        updatedBy: null,
      };
    }
    if (!store.inTx()) cache.set(section, entry);
    return entry;
  };

  /** @returns {Promise<Settings>} */
  const loadAll = async () => {
    const all = /** @type {any} */ ({});
    for (const section of SETTINGS_SECTIONS) {
      const entry = await load(section);
      all[section] = entry.value;
    }
    return all;
  };

  /**
   * @param {SettingsSection} section
   * @param {any} previous
   * @param {any} next
   */
  const storeSecrets = async (section, previous, next) => {
    for (const path of secretPaths(section, next)) {
      const item = getAt(next, path);
      if (typeof item !== "string" || item === "") continue;
      if (isSecretRef(item)) {
        await secrets.get(refToId(item));
        continue;
      }
      const ref = await secrets.toRef(item, { kind: `settings.${section}`, label: path.join(".") });
      setAt(next, path, ref);
    }
    const keep = collectRefs(section, next);
    for (const ref of collectRefs(section, previous)) {
      if (!keep.has(ref)) await secrets.remove(refToId(ref)).catch(() => {});
    }
  };

  /**
   * @param {SettingsSection} section
   * @param {unknown} patch
   * @param {{ by?: string | null, expectedVersion?: number | null, replace?: boolean }} options
   * @returns {Promise<SettingsEntry>}
   */
  const write = async (section, patch, options) => {
    if (!options.replace && !isPlainObject(patch)) throw invalid(`settings patch for ${section} must be an object`);
    const current = await load(section);
    if (
      options.expectedVersion !== undefined &&
      options.expectedVersion !== null &&
      options.expectedVersion !== current.version
    ) {
      throw conflict(
        `settings section ${section} changed (version ${current.version}, expected ${options.expectedVersion})`,
        {
          version: current.version,
        },
      );
    }
    const merged = options.replace ? structuredClone(patch) : mergePatch(current.value, patch);
    await storeSecrets(section, current.value, merged);
    const result = SECTION_SCHEMAS[section].safeParse(merged);
    if (!result.success) {
      throw new VespiaryError("E_INVALID", `invalid ${section} settings: ${z.prettifyError(result.error)}`, {
        details: result.error.issues.map((issue) => ({
          path: [section, ...issue.path.map(String)],
          message: issue.message,
        })),
      });
    }
    const value = result.data;
    const stored = await loadAll();
    const all = /** @type {Settings} */ ({ ...stored, [section]: value });
    for (const validator of validators) {
      let message;
      try {
        message = await validator(section, value, all);
      } catch (error) {
        if (isVespiaryError(error)) throw error;
        message = /** @type {Error} */ (error).message;
      }
      if (message) throw invalid(message);
    }
    const now = clock.now();
    const version = current.version + 1;
    const by = options.by ?? null;
    const [sql, params] =
      current.version === 0
        ? [
            `INSERT INTO settings (key, value, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO NOTHING`,
            [section, toJson(value), version, now, by],
          ]
        : [
            "UPDATE settings SET value = ?, version = ?, updated_at = ?, updated_by = ? WHERE key = ? AND version = ?",
            [toJson(value), version, now, by, section, current.version],
          ];
    const written = await store.run(sql, params);
    if (written.changes === 0) throw conflict(`settings section ${section} changed concurrently`);
    /** @type {SettingsEntry} */
    const entry = { section, value, version, updatedAt: now, updatedBy: by };
    tx.onCommit(() => cache.set(section, entry));
    await tx.append("settings.changed", { kind: "settings", id: section }, { section, version, by });
    return entry;
  };

  const service = {
    /**
     * @template {SettingsSection} S
     * @param {S} section
     * @returns {Promise<Settings[S]>}
     */
    async get(section) {
      const entry = await load(assertSection(section));
      return structuredClone(entry.value);
    },

    /** @returns {Promise<Settings>} */
    async getAll() {
      const all = await loadAll();
      return structuredClone(all);
    },

    /**
     * @param {string} section
     * @returns {Promise<SettingsEntry>}
     */
    async entry(section) {
      const entry = await load(assertSection(section));
      return structuredClone(entry);
    },

    /** @returns {Promise<SettingsEntry[]>} */
    async entries() {
      /** @type {SettingsEntry[]} */
      const out = [];
      for (const section of SETTINGS_SECTIONS) {
        const entry = await load(section);
        out.push(structuredClone(entry));
      }
      return out;
    },

    /**
     * Merge-patch one section (arrays replace), validate, store, bump its version. `expectedVersion` gives optimistic
     * concurrency (E_CONFLICT on mismatch); `replace` swaps the whole section instead of merging. Plaintext in secret
     * fields is moved to the secrets table and replaced by a ref; refs no longer used are deleted.
     * @param {string} section
     * @param {unknown} patch
     * @param {{ by?: string | null, expectedVersion?: number | null, replace?: boolean }} [options]
     * @returns {Promise<SettingsEntry>}
     */
    async update(section, patch, options = {}) {
      const name = assertSection(section);
      const entry = await tx.run(() => write(name, patch, options));
      return structuredClone(entry);
    },

    /**
     * Several sections atomically (no version check).
     * @param {Record<string, unknown>} patches
     * @param {{ by?: string | null, replace?: boolean }} [options]
     * @returns {Promise<SettingsEntry[]>}
     */
    async updateMany(patches, options = {}) {
      const names = Object.keys(patches).map(assertSection);
      const entries = await tx.run(async () => {
        /** @type {SettingsEntry[]} */
        const out = [];
        for (const name of names) {
          const entry = await write(name, patches[name], options);
          out.push(entry);
        }
        return out;
      });
      return structuredClone(entries);
    },

    /**
     * @param {string} section
     * @returns {Promise<boolean>} whether the section has ever been written (seeding only fills unwritten ones)
     */
    async isWritten(section) {
      const row = await store.get("SELECT version FROM settings WHERE key = ?", [assertSection(section)]);
      return Boolean(row);
    },

    /**
     * @param {SettingsValidator} validator
     * @returns {() => void} unregister
     */
    registerValidator(validator) {
      validators.add(validator);
      return () => {
        validators.delete(validator);
      };
    },

    defaults: defaultSettings,

    /** Drops the in-memory cache (tests, or after an out-of-band DB change). */
    invalidate() {
      cache.clear();
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createSettingsService>} SettingsService */
