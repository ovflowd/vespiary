import { hash } from 'node:crypto';

import { landingSchema } from '#config/sections/landing.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';
import { compareVersions } from '#updates/versions.mjs';

import { landingApprovers } from './landing-approvers.mjs';

/** @import { z } from 'zod' */
/** @import { projectRules } from '#config/sections/landing.mjs' */
/** @import { ConfirmLoosening, LandingChange } from './settings-types.d.ts' */
/** @import { ServiceDeps, SettingsService } from './types.d.ts' */
/** @typedef {z.output<typeof landingSchema>} Rules */
/** @typedef {z.output<typeof projectRules>} OwnRules */

export const UPGRADED_RULES = landingSchema.parse(undefined);

/** @param {Rules} defaults - Rules of all projects
 * @param {Record<string, any>} [overrides] - A project's `providerOverrides`
 * @returns {Rules} What applies to the project */
export const resolveRules = (defaults, overrides) => ({
  ...defaults,
  ...overrides?.rules,
});

/** A standing approval is given under one rule, and ends with it.
 * @param {Rules} rules - What applies
 * @returns {string} Stands for it */
export const digestRules = ({ minApprovals, countOwnApprovals }) =>
  hash('sha256', JSON.stringify([minApprovals, countOwnApprovals]), 'hex');

/** Whether the first value of a rule lets more land than the second. */
const looser = {
  /** @type {(a: number, b: number) => boolean} */
  minApprovals: (a, b) => a < b,
  /** @type {(a: boolean, b: boolean) => boolean} */
  countOwnApprovals: (a, b) => a && !b,
};
const STRICTEST = { minApprovals: 5, countOwnApprovals: false };
const KEYS = /** @type {(keyof Rules)[]} */ (Object.keys(looser));

/** @param {keyof Rules} key - A rule
 * @param {any} a - One value
 * @param {any} b - Another
 * @returns {boolean} Whether `a` lets more land */
const isLooser = (key, a, b) =>
  /** @type {(a: any, b: any) => boolean} */ (looser[key])(a, b);

/** @param {Rules} before - As they are
 * @param {Rules} after - As they would be
 * @returns {boolean} Whether the change loosens them.
 */
export const loosensDefaults = (before, after) =>
  KEYS.some(key => isLooser(key, after[key], before[key]));

/** A value of a project's own also outlives a default that gets stricter
 * later, so setting any but the strictest counts as loosening.
 * @param {Rules} defaults - Rules of all projects
 * @param {OwnRules} [before] - What the project set
 * @param {OwnRules} [after] - What it would set
 * @returns {boolean} Whether the project's values loosen the rules.
 */
export const loosensProject = (defaults, before = {}, after = {}) =>
  KEYS.some(key => {
    const old = before[key] ?? defaults[key];
    const next = after[key] ?? defaults[key];
    return (
      isLooser(key, next, old) ||
      (after[key] !== undefined &&
        after[key] !== before[key] &&
        after[key] !== STRICTEST[key])
    );
  });

/** A release before this rule would land on one approval, so the number can
 * only go up once every member that may lead runs this version.
 * @param {ServiceDeps} deps - The store
 * @param {number} wanted - The new minimum */
const assertEnough = async (deps, wanted) => {
  const people = await landingApprovers(deps);
  if (wanted > Math.max(1, people.length)) {
    throw invalid(
      `Only ${people.length} ${people.length === 1 ? 'person' : 'people'} can approve landings, so ${wanted} approvals can never be reached`
    );
  }
  const members = await deps.store.all(
    "SELECT name, version FROM nodes WHERE role <> 'satellite' ORDER BY name"
  );
  const old = members.find(
    ({ version }) => compareVersions(String(version), VERSION) < 0
  );
  if (old) {
    throw invalid(
      `${old.name} runs Vespiary ${old.version}, which lands on one approval. Update or remove it first`
    );
  }
};

/**
 * @param {Rules} rules - As they would be
 * @returns {string} The rules as a phrase.
 */
const inWords = ({ minApprovals, countOwnApprovals }) =>
  `${minApprovals} ${minApprovals === 1 ? 'approval' : 'approvals'} needed, approvals of people who had a part ${countOwnApprovals ? 'count' : 'do not count'}`;

/** The last word on a write of the rules. Only a caller that can ask an owner
 * for their passkey passes `confirm`, so every other way in may only tighten.
 * @param {ServiceDeps} deps - The store, inside the write
 * @param {LandingChange & {loosens: boolean, confirm?: (change: LandingChange & {sentence: string}) => Promise<void>}} write - The change */
export const assertRuleChange = async (
  deps,
  { loosens, confirm, ...change }
) => {
  const { before, after, project } = change;
  if (after.minApprovals > before.minApprovals) {
    await assertEnough(deps, after.minApprovals);
  }
  if (!loosens) {
    return;
  }
  const where = project ? `of the project ${project.name}` : 'of all projects';
  // A project's own value needs the passkey even where it is stricter today.
  const verb = project ? 'Set' : 'Loosen';
  const sentence = `${verb} the landing approval rule ${where}: ${inWords(after)}`;
  if (!confirm) {
    throw forbidden(
      `${sentence}. Only an owner can do this, on the dashboard with a passkey`
    );
  }
  await confirm({ ...change, sentence });
};

/**
 * A write of a project may not loosen its landing approval rule by itself.
 *
 * @param {ServiceDeps & { settings: SettingsService }} deps - Project services, inside the write
 * @param {{ id: string, name: string, providerOverrides: Record<string, any> } | null} current - The project, none for a new one
 * @param {{ name?: string, providerOverrides?: Record<string, any> }} data - What is written
 * @param {ConfirmLoosening} [confirm] - Asks an owner for their passkey
 * @returns {Promise<void>}
 */
export const assertProjectRules = async (deps, current, data, confirm) => {
  const after = data.providerOverrides;
  if (after === undefined) {
    return;
  }
  const defaults = await deps.settings.get('landing');
  const before = current?.providerOverrides;

  await assertRuleChange(deps, {
    before: resolveRules(defaults, before),
    after: resolveRules(defaults, after),
    project: current ?? { id: null, name: String(data.name) },
    loosens: loosensProject(defaults, before?.rules, after.rules),
    confirm,
  });
};
