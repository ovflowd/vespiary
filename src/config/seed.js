import { VespiaryError } from "../core/errors.js";
import { resolveValueRef } from "./bootstrap.js";
import { isPlainObject, isSettingsSection, secretPaths } from "./settings.js";

/** @import { Services } from '../services/index.js' */

/**
 * What `applySeed` uses of the services, so the CLI's REST facade can implement exactly this.
 * @typedef {object} SeedServices
 * @property {Pick<Services['settings'], 'isWritten' | 'update'>} settings
 * @property {Pick<Services['projects'], 'find' | 'create' | 'update'>} projects
 * @property {Pick<Services['people'], 'list' | 'create' | 'update'>} people
 * @property {Pick<Services['accounts'], 'list' | 'create' | 'update'>} accounts
 */

/**
 * @typedef {object} SeedReport
 * @property {string[]} settings   sections written
 * @property {string[]} projects   names created or (with force) updated
 * @property {string[]} people
 * @property {string[]} accounts   `provider/label`
 */

/**
 * @param {string} section
 * @param {any} value
 * @param {NodeJS.ProcessEnv} env
 */
async function resolveSettingSecrets(section, value, env) {
  const copy = structuredClone(value);
  for (const path of secretPaths(section, copy)) {
    let parent = copy;
    for (const key of path.slice(0, -1)) parent = parent[key];
    const key = /** @type {string | number} */ (path.at(-1));
    if (typeof parent[key] !== "string") continue;
    const resolved = await resolveValueRef(parent[key], env);
    parent[key] = resolved;
  }
  return copy;
}

/**
 * Applies `seed` from the bootstrap config. Without `force` only empty things are filled: settings sections that
 * were never written, and projects/people/accounts that do not exist yet. With `force` (`vespiary config import
 * --force`) seed values overwrite. Secret values may be `env:NAME` or `file:/path`.
 * @param {{ services: SeedServices, seed: import('./bootstrap.js').BootstrapConfig['seed'], force?: boolean,
 *   env?: NodeJS.ProcessEnv, by?: string }} options
 * @returns {Promise<SeedReport>}
 */
export async function applySeed({ services, seed, force = false, env = process.env, by = "seed" }) {
  /** @type {SeedReport} */
  const report = { settings: [], projects: [], people: [], accounts: [] };

  for (const [section, value] of Object.entries(seed.settings ?? {})) {
    if (!isSettingsSection(section)) throw new VespiaryError("E_INVALID", `seed: unknown settings section ${section}`);
    if (!isPlainObject(value)) throw new VespiaryError("E_INVALID", `seed: settings.${section} must be a mapping`);
    const written = await services.settings.isWritten(section);
    if (written && !force) continue;
    const resolved = await resolveSettingSecrets(section, value, env);
    await services.settings.update(section, resolved, { by });
    report.settings.push(section);
  }

  for (const input of seed.projects ?? []) {
    const name = String(input.name ?? "");
    const existing = await services.projects.find(name);
    if (existing && !force) continue;
    if (existing) {
      const { name: _name, sourceKind: _sourceKind, ...patch } = input;
      await services.projects.update(existing.id, /** @type {any} */ (patch));
    } else {
      await services.projects.create(/** @type {any} */ (input));
    }
    report.projects.push(name);
  }

  const people = await services.people.list();
  for (const input of seed.people ?? []) {
    const name = String(input.name ?? "");
    const existing = people.find((person) => person.name === name);
    if (existing && !force) continue;
    if (existing) {
      const { name: _name, ...patch } = input;
      await services.people.update(existing.id, /** @type {any} */ (patch));
    } else {
      await services.people.create(/** @type {any} */ (input));
    }
    report.people.push(name);
  }

  const accounts = await services.accounts.list();
  for (const input of seed.accounts ?? []) {
    const provider = String(input.provider ?? "");
    const label = String(input.label ?? "");
    let secret = input.secret;
    if (typeof secret === "string") secret = await resolveValueRef(secret, env);
    const existing = accounts.find((account) => account.provider === provider && account.label === label);
    if (existing && !force) continue;
    if (existing) {
      const { provider: _provider, authKind: _authKind, label: _label, ...patch } = input;
      await services.accounts.update(
        existing.id,
        /** @type {any} */ ({ ...patch, ...(secret === undefined ? {} : { secret }) }),
      );
    } else {
      await services.accounts.create(/** @type {any} */ ({ ...input, ...(secret === undefined ? {} : { secret }) }));
    }
    report.accounts.push(`${provider}/${label}`);
  }

  return report;
}
