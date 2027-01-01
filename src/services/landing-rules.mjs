import { hash } from 'node:crypto';

import { landingSchema } from '#config/sections/landing.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';
import { QUEUE_NAMESPACE } from '#git/queue/constants.mjs';
import { repositoryOf } from '#git/remote.mjs';
import { fromJson } from '#store/columns.mjs';
import { compareVersions, lineOf } from '#updates/versions.mjs';

import { leaveOutAloneWords } from './check-step-leave.mjs';
import { assertReachable } from './landing-approvers.mjs';
import { ownSwitch } from './orchestrator-switch.mjs';

/** @import { z } from 'zod' */
/** @import { projectRules } from '#config/sections/landing.mjs' */
/** @import { ConfirmLoosening, LandingChange } from './settings-types.d.ts' */
/** @import { Project, ServiceDeps, SettingsService } from './types.d.ts' */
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
  /** @type {(a: boolean, b: boolean) => boolean} */
  orchestratorApproves: (a, b) => a && !b,
};
const STRICTEST = {
  minApprovals: 5,
  countOwnApprovals: false,
  orchestratorApproves: false,
};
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
 * later, so setting any but the strictest counts as loosening. It outlives a
 * looser one too, so removing a value equal to the default counts as well.
 * @param {Rules} defaults - Rules of all projects
 * @param {Partial<Rules>} [before] - What the project set
 * @param {Partial<Rules>} [after] - What it would set
 * @returns {boolean} Whether the project's values loosen the rules.
 */
export const loosensProject = (defaults, before = {}, after = {}) =>
  KEYS.some(key => {
    const old = before[key] ?? defaults[key];
    const next = after[key] ?? defaults[key];
    return (
      isLooser(key, next, old) ||
      (after[key] === undefined && before[key] === defaults[key]) ||
      (after[key] !== undefined &&
        after[key] !== before[key] &&
        after[key] !== STRICTEST[key])
    );
  });

/** The first release with this rule. The withdrawn 0.2.0 does not have it. */
const FIRST_WITH_RULE = '0.2.1';
const LAST_OLD_RC = '0.3.0-rc.12';

/** The numbering started again after the 0.3.0 release candidates, so those
 * are older than 0.2.1 although they compare as newer.
 * @param {string} version - A member's release
 * @returns {boolean} Whether it keeps to this rule */
const knowsRule = version =>
  version === VERSION ||
  (compareVersions(lineOf(version), FIRST_WITH_RULE) >= 0 &&
    !(
      /^v?0\.3\.0-rc\.\d+(?:\+.*)?$/.test(version) &&
      compareVersions(version, LAST_OLD_RC) <= 0
    ));

/** Satellites never lead, so they never land.
 * @template {{role: unknown, version: unknown}} T
 * @param {T[]} nodes - Registered nodes
 * @returns {T[]} The members that would land on one approval */
export const olderMembers = nodes =>
  nodes.filter(
    ({ role, version }) => role !== 'satellite' && !knowsRule(String(version))
  );

/** A release before this rule would land on one approval, so the number can
 * only go up once every member that may lead keeps to it.
 * @param {ServiceDeps} deps - The store
 * @param {number} wanted - The new minimum
 * @param {LandingChange['project']} project - The one project, if it is for one */
const assertEnough = async (deps, wanted, project) => {
  await assertReachable(deps, wanted, project);
  const nodes = await deps.store.all(
    'SELECT name, role, version FROM nodes ORDER BY name'
  );
  const [old] = olderMembers(
    /** @type {{name: string, role: string, version: string}[]} */ (nodes)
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
const inWords = ({ minApprovals, countOwnApprovals, orchestratorApproves }) =>
  `${minApprovals} ${minApprovals === 1 ? 'approval' : 'approvals'} needed, approvals of people who had a part ${countOwnApprovals ? 'count' : 'do not count'}${orchestratorApproves ? ', the orchestrator may approve' : ''}`;

/** Only a caller that can ask an owner for their passkey passes `confirm`.
 * @param {((change: LandingChange & {sentence: string}) => Promise<void>) | undefined} confirm - Asks
 * @param {LandingChange & {sentence: string}} change - What lets more land */
const askOwner = async (confirm, change) => {
  if (!confirm) {
    throw forbidden(
      `${change.sentence}. Only an owner can do this, on the dashboard with a passkey`
    );
  }
  await confirm(change);
};

/** The last word on a write of the rules. Every way in that cannot ask an owner
 * may only tighten.
 * @param {ServiceDeps} deps - The store, inside the write
 * @param {LandingChange & {loosens: boolean, confirm?: (change: LandingChange & {sentence: string}) => Promise<void>}} write - The change */
export const assertRuleChange = async (
  deps,
  { loosens, confirm, ...change }
) => {
  const { before, after, project } = change;
  if (after.minApprovals > before.minApprovals) {
    await assertEnough(deps, after.minApprovals, project);
  }
  if (!loosens) {
    return;
  }
  const where = project ? `of the project ${project.name}` : 'of all projects';
  // A project's own value needs the passkey even where it is stricter today.
  const verb = project ? 'Set' : 'Loosen';
  const sentence = `${verb} the landing approval rule ${where}: ${inWords(after)}`;
  await askOwner(confirm, { ...change, sentence });
};

/** @param {Rules} defaults - Rules of all projects
 * @param {Record<string, any>|undefined} overrides - A project's overrides
 * @param {boolean} [own] - Its own switch for the orchestrator
 * @returns {Rules} What applies to the project, the switch included */
const appliesTo = (defaults, overrides, own) => ({
  ...resolveRules(defaults, overrides),
  orchestratorApproves: own ?? defaults.orchestratorApproves,
});

/** A project's own rule goes with it, so taking the project away is for
 * owners, like taking the rule back. A switch that is off goes too.
 *
 * @param {Rules} defaults - Rules of all projects
 * @param {{ id: string, name: string, providerOverrides: Record<string, any> }} project - The project
 * @param {{ deps: ServiceDeps, what: string, confirm?: ConfirmLoosening }} write - How it goes */
const assertTakenAway = async (defaults, project, write) => {
  const { id, name, providerOverrides } = project;
  const { deps, what, confirm } = write;
  const own = await ownSwitch(deps, id);
  const before = appliesTo(defaults, providerOverrides, own);
  const switchedOn =
    defaults.orchestratorApproves && !before.orchestratorApproves;
  if (switchedOn || loosensProject(defaults, providerOverrides.rules)) {
    await askOwner(confirm, {
      before,
      after: defaults,
      project: { id: null, name },
      sentence: `${what}, which has a landing approval rule of its own`,
    });
  }
};

/** Two projects on one repository push to the same branches, so none there may
 * come to ask for less than another without an owner.
 *
 * @param {ServiceDeps} deps - The store, inside the write
 * @param {{ id: string | null, name: string, source: string, rules: Rules }} project - As it would be
 * @param {{ defaults: Rules, confirm?: ConfirmLoosening }} write - The write */
const assertBeside = async (deps, project, { defaults, confirm }) => {
  const { id, name, source, rules } = project;
  const rows = await deps.store.all(
    "SELECT id, name, source, provider_overrides FROM projects WHERE source_kind = 'git' ORDER BY name"
  );
  const repository = repositoryOf(source);
  for (const other of rows) {
    if (other.id === id || repositoryOf(String(other.source)) !== repository) {
      continue;
    }
    const own = await ownSwitch(deps, String(other.id));
    const theirs = appliesTo(
      defaults,
      /** @type {Record<string, any>} */ (
        fromJson(other.provider_overrides, {})
      ),
      own
    );
    if (loosensDefaults(theirs, rules)) {
      await askOwner(confirm, {
        before: theirs,
        after: rules,
        project: { id: null, name },
        sentence: `Put the project ${name} on the repository of ${other.name} with a looser landing approval rule: ${inWords(rules)}`,
      });
      return;
    }
  }
};

/** A queue is found by the source as it is written, so under another one it
 * starts empty and what somebody answered in it no longer holds the work. That
 * counts for a move too, as a second one brings the repository back under
 * another spelling.
 *
 * @param {ServiceDeps} deps - The store, inside the write
 * @param {string} projectId - The project
 * @returns {Promise<boolean>} Whether a queue of it holds work not yet landed */
const holdsQueuedWork = async ({ store }, projectId) => {
  const rows = await store.all('SELECT value FROM kv WHERE namespace = ?', [
    QUEUE_NAMESPACE,
  ]);
  return rows.some(row => {
    const lane = /** @type {any} */ (fromJson(row.value, null));
    return (
      lane?.project === projectId &&
      lane.entries.some(
        (/** @type {{state: string}} */ { state }) =>
          !state.startsWith('landed')
      )
    );
  });
};

/** A source that changes leaves one repository and joins another.
 *
 * @param {ServiceDeps} deps - The store, inside the write
 * @param {Project | null} current - The project, none for a new one
 * @param {{ name: string, source: string, rules: Rules }} next - As it would be
 * @param {{ defaults: Rules, confirm?: ConfirmLoosening }} write - The write */
const assertRepository = async (deps, current, next, write) => {
  const { defaults, confirm } = write;
  if (current && repositoryOf(current.source) !== repositoryOf(next.source)) {
    const what = `Move the project ${current.name} to another repository`;
    await assertTakenAway(defaults, current, { deps, what, confirm });
  }
  if (current) {
    const held = await holdsQueuedWork(deps, current.id);
    if (held) {
      await askOwner(confirm, {
        before: next.rules,
        after: next.rules,
        project: { id: null, name: current.name },
        sentence: `Change the source of ${current.name}, which starts its merge queue empty and drops what people answered there`,
      });
    }
  }
  await assertBeside(deps, { ...next, id: current?.id ?? null }, write);
};

/** Letting a check be left out of work that lands without a person is
 * confirmed as a loosening, here also for writers that ask nothing themselves,
 * such as a seed.
 * @param {{ providerOverrides?: Record<string, any> }} data - What is written
 * @param {Project | null} current - The project, none for a new one
 * @param {{ before: Rules, after: Rules, project: { id: string | null, name: string }, queue: Parameters<typeof leaveOutAloneWords>[3], confirm?: ConfirmLoosening }} write - The write, with the queue's defaults */
const assertLeftOutAlone = async (data, current, write) => {
  const { confirm, queue, ...change } = write;
  const words = leaveOutAloneWords(
    change.project.name,
    current?.providerOverrides,
    data.providerOverrides,
    queue
  );
  if (words) {
    await askOwner(confirm, {
      ...change,
      ownRule: current !== null,
      sentence: words.replace(/^./, start => start.toUpperCase()),
    });
  }
};

/**
 * A write of a project may not loosen its landing approval rule by itself, nor
 * get around one by way of the repository.
 *
 * @param {ServiceDeps & { settings: SettingsService }} deps - Project services, inside the write
 * @param {Project | null} current - The project, none for a new one
 * @param {{ name?: string, sourceKind?: string, source?: string, providerOverrides?: Record<string, any> }} data - What is written
 * @param {ConfirmLoosening} [confirm] - Asks an owner for their passkey
 * @returns {Promise<void>}
 */
export const assertProjectRules = async (deps, current, data, confirm) => {
  const defaults = await deps.settings.get('landing');
  const before = current?.providerOverrides;
  const after = data.providerOverrides ?? before;
  const project = current ?? { id: null, name: String(data.name) };
  // A write of the project never changes its switch, and a new one has none.
  const own = await ownSwitch(deps, String(current?.id));
  const applied = appliesTo(defaults, before, own);
  const rules = appliesTo(defaults, after, own);

  await assertRuleChange(deps, {
    before: applied,
    after: rules,
    project,
    loosens: loosensProject(
      defaults,
      /** @type {OwnRules | undefined} */ (before?.rules),
      /** @type {OwnRules | undefined} */ (after?.rules)
    ),
    ownRule: current !== null,
    confirm,
  });
  const queue = await deps.settings.get('mergeQueue');
  await assertLeftOutAlone(data, current, {
    before: applied,
    after: rules,
    project,
    confirm,
    queue,
  });

  const kind = current?.sourceKind ?? data.sourceKind;
  if (kind !== 'git') {
    return;
  }
  const { name } = project;
  if (data.source && data.source !== current?.source) {
    const next = { name, source: data.source, rules };
    await assertRepository(deps, current, next, { defaults, confirm });
  } else if (current && loosensDefaults(applied, rules)) {
    const next = { id: current.id, name, source: current.source, rules };
    await assertBeside(deps, next, { defaults, confirm });
  }
};

/**
 * Deleting a project may not shed its landing approval rule.
 *
 * @param {ServiceDeps & { settings: SettingsService }} deps - Project services, inside the write
 * @param {Project} project - About to be deleted
 * @param {ConfirmLoosening} [confirm] - Asks an owner for their passkey
 * @returns {Promise<void>}
 */
export const assertProjectRemoval = async (deps, project, confirm) => {
  const defaults = await deps.settings.get('landing');
  const what = `Delete the project ${project.name}`;
  await assertTakenAway(defaults, project, { deps, what, confirm });
};

/**
 * Turning the orchestrator on for a project lets waiting work land, so that
 * takes a passkey. Turning it off only tightens.
 *
 * @param {ServiceDeps & { settings: SettingsService }} deps - Project services, inside the write
 * @param {Project} project - The project
 * @param {boolean | null} next - Its own value, null to follow the default
 * @param {ConfirmLoosening} [confirm] - Asks an owner for their passkey
 * @returns {Promise<void>}
 */
export const assertSwitchChange = async (deps, project, next, confirm) => {
  const defaults = await deps.settings.get('landing');
  const own = await ownSwitch(deps, project.id);
  const overrides = project.providerOverrides;
  const before = appliesTo(defaults, overrides, own);
  const after = appliesTo(defaults, overrides, next ?? undefined);
  // A value of its own stays on when the default is turned off later.
  const pinned = next === true && own !== true;
  // An "off" of its own holds when the default is turned on later, so taking
  // it away is for owners, like any own value.
  const unpinned = next === null && own === false;

  await assertRuleChange(deps, {
    before,
    after,
    project,
    ownRule: true,
    loosens: pinned || unpinned || loosensDefaults(before, after),
    confirm,
  });

  if (project.sourceKind === 'git' && loosensDefaults(before, after)) {
    const { id, name, source } = project;
    const beside = { id, name, source, rules: after };
    await assertBeside(deps, beside, { defaults, confirm });
  }
};
