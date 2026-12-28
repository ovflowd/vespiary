/**
 * What a model or effort nobody chose comes to: the one a level of Vespiary's
 * settings gives, or the one the provider's CLI picks by itself, which only
 * its earlier runs can tell.
 */

import { providerLabel } from './format.mjs';
import {
  ID_EXTRAS,
  modelChoice,
  modelRow,
  prettyModelName,
} from './model-choices.mjs';

/** @import { Catalogue } from './model-choices.mjs' */

/** @typedef {{ level: string, value?: string | null }} Preset */
/**
 * What the settings give, null where they leave it to the CLI. A `Node` level
 * without a value differs between the nodes.
 *
 * @typedef {{ model?: Preset | null, effort?: Preset | null }} Defaults
 */
/** @typedef {(known: Catalogue | null | undefined, chosen?: string) => Defaults} DefaultsOf */

/**
 * @param {string} level - Where it is set
 * @param {string | null | undefined} value - What is set there
 * @returns {Preset | null} Null when nothing is
 */
const preset = (level, value) => (value ? { level, value } : null);

/**
 * @param {Catalogue | null | undefined} known - The provider's defaults
 * @returns {string | null | undefined} The model its own settings give
 */
const providerModel = known =>
  known?.preferredModels?.[0] ?? known?.defaults?.model;

/**
 * @param {Catalogue | null | undefined} known - The provider's models
 * @param {string | null | undefined} model - The model that runs
 * @param {string} level - An effort level
 * @returns {boolean} Whether the model has it, as far as the list tells
 */
const has = (known, model, level) => {
  const efforts = model ? modelRow(known, model)?.efforts : undefined;

  return efforts?.includes(level) ?? true;
};

/**
 * @param {Catalogue | null | undefined} known - The provider's defaults
 * @param {string | null | undefined} model - The model that runs
 * @returns {Preset | null} The provider's own level, where the model has it
 */
const providerEffort = (known, model) => {
  const level = known?.defaults?.effort;

  return level && has(known, model, level) ? preset('Provider', level) : null;
};

/**
 * An orchestrator takes what its provider's settings give.
 *
 * @type {DefaultsOf}
 */
export const orchestratorDefaults = (known, chosen) => {
  const model = preset('Provider', providerModel(known));

  return { model, effort: providerEffort(known, chosen || model?.value) };
};

/**
 * The swarm's settings fall back to the provider's.
 *
 * @type {DefaultsOf}
 */
export const swarmDefaults = orchestratorDefaults;

/**
 * @param {Catalogue | null | undefined} known - The provider's defaults
 * @returns {Preset | null} The model a job gets when nothing nearer sets one
 */
const queueModel = known => {
  const { model: own, swarm } = known?.defaults ?? {};

  return (
    preset('Provider', known?.preferredModels?.[0]) ??
    preset('Swarm', swarm?.model) ??
    preset('Provider', own)
  );
};

/**
 * As the queue picks it: the first level set, the provider's last. A model of
 * the job's own passes over a level it lacks.
 *
 * @param {Catalogue | null | undefined} known - The provider's defaults
 * @param {(Preset | null)[]} set - The levels before the provider's, in order
 * @param {{ model: string | null | undefined, own: boolean }} runs - The model
 * that runs, and whether it was chosen for the job
 * @returns {Preset | null} The level the job gets
 */
const queueEffort = (known, set, { model, own }) =>
  set.find(item => item?.value && (!own || has(known, model, item.value))) ??
  providerEffort(known, model);

/**
 * What the queue gives a job whose project and node set nothing.
 *
 * @type {DefaultsOf}
 */
export const queueDefaults = (known, chosen) => {
  const model = queueModel(known);
  const swarm = preset('Swarm', known?.defaults?.swarm?.effort);
  const runs = { model: chosen || model?.value, own: Boolean(chosen) };

  return { model, effort: queueEffort(known, [swarm], runs) };
};

/**
 * @param {Preset[] | (Preset | null)[]} set - What each node gets
 * @param {Preset | null} shared - What a node without a preference gets
 * @returns {Preset | null} The one they agree on, else that they differ
 */
const agreed = (set, shared) =>
  set.every(item => item?.value === shared?.value) ? shared : { level: 'Node' };

/**
 * What a new job gets, as the queue resolves it: its project comes first, then
 * its node.
 *
 * @param {Record<string, string>} job - Provider, model and pinned node
 * @param {any} swarm - Swarm settings, if loaded
 * @param {any} overrides - The project's agent defaults
 * @returns {DefaultsOf} Its defaults
 */
export const jobDefaults = (job, swarm, overrides) => known => {
  if (!swarm) {
    return {};
  }

  const provider = job.provider || swarm.provider;
  const own = provider === swarm.provider ? swarm : null;
  const catalogue = {
    efforts: [],
    models: [],
    ...known,
    defaults: { ...known?.defaults, swarm: own },
  };
  const override = overrides?.[provider];
  const project = typeof override === 'string' ? { model: override } : override;
  /** @type {any[]} */
  const nodes = (swarm.nodeModels ?? []).filter(
    (/** @type {any} */ row) =>
      row.provider === provider &&
      (!job.nodeAffinity || row.nodeId === job.nodeAffinity)
  );
  /** @param {any} [row] - Node preference
   * @returns {Preset | null} The model there, when the job names none */
  const modelOn = row =>
    preset('Project', project?.model) ??
    preset('Node', row?.model) ??
    queueModel(catalogue);
  /** @param {any} [row] - Node preference
   * @returns {Preset | null} The level there */
  const effortOn = row =>
    queueEffort(
      catalogue,
      [
        preset('Project', project?.effort),
        preset('Node', row?.effort),
        preset('Swarm', own?.effort),
      ],
      { model: job.model || modelOn(row)?.value, own: Boolean(job.model) }
    );
  /**
   * @param {(row?: any) => Preset | null} on - What a node gets
   * @returns {Preset | null} The node-specific preset or the preset shared by all eligible nodes.
   */
  const resolve = on =>
    job.nodeAffinity
      ? on(nodes[0])
      : agreed(
          nodes.map(row => on(row)),
          on()
        );

  return { model: resolve(modelOn), effort: resolve(effortOn) };
};

/**
 * A model as a default names it.
 *
 * @param {string} provider - Provider id
 * @param {string} id - Model id
 * @param {Catalogue | null | undefined} known - The provider's models
 * @param {boolean} [full] - Include the family prefix in a picker
 * @returns {string} e.g. `Opus 5.6`
 */
const nameOf = (provider, id, known, full = false) => {
  const listed = modelChoice(known, id).label;

  const name = listed || prettyModelName(provider, id.replace(ID_EXTRAS, ''));
  return full ? name : name.replace(/^Claude /u, '');
};

/** Tells a provider default somebody saved from what its CLI picks. */
export const SET_HERE = 'Set in Settings';

/**
 * Who decides on a model nobody chose, unless its label says so.
 *
 * @param {string} cli - The provider's name, empty while unknown
 * @param {Preset | null | undefined} set - What the settings give
 * @param {boolean} ran - Whether an earlier run told the model
 * @returns {string} A few words, or nothing to add
 */
const hintOf = (cli, set, ran) => {
  if (set) {
    if (!set.value) {
      return 'Depends on the node that runs it';
    }
    return set.level === 'Provider' ? SET_HERE : '';
  }
  // The label names the CLI already.
  return cli && ran ? 'As in its last run' : '';
};

/**
 * The last run that tells what the CLI picks. A session without an account runs
 * on the CLI's own login. A choice without one leaves the account open.
 *
 * @param {Catalogue | null | undefined} known - The provider's last runs
 * @param {{ accountId?: string | null, session?: { accountId?: string | null } | null }} choice - The
 * account chosen, or the session that runs
 * @returns {{ model: string } | undefined} The newest run of that account, else
 * the newest of any
 */
const lastRun = (known, { accountId, session }) => {
  const runs = known?.defaults?.lastRuns ?? [];
  const account = session ? session.accountId : accountId || undefined;

  return runs.find(item => item.accountId === account) ?? runs[0];
};

/**
 * @param {Catalogue | null | undefined} known - The provider's last runs
 * @param {{ defaults?: Defaults, accountId?: string | null, session?: { accountId?: string | null } | null }} [choice] - What
 * the settings give, and the account chosen or the session that runs
 * @returns {string} The model an empty choice comes to, empty when nothing
 * says which
 */
export const emptyModel = (known, choice = {}) => {
  const set = choice.defaults?.model;

  return (
    (set
      ? set.value
      : (known?.defaults?.cliModel ?? lastRun(known, choice)?.model)) ?? ''
  );
};

/**
 * What an empty model choice says, in full and for a narrow row, and who
 * decides when the settings do not.
 *
 * @param {string} provider - Provider that runs, empty while unknown
 * @param {Catalogue | null | undefined} known - Its models and defaults
 * @param {{ defaults?: Defaults, accountId?: string | null, session?: { accountId?: string | null } | null, inherited?: boolean }} [choice] - What
 * the settings give, the account chosen or the session that runs, and whether
 * the provider is the swarm's too
 * @returns {{ label: string, short: string, hint: string }} The texts
 */
export const defaultModel = (provider, known, choice = {}) => {
  const { defaults, inherited } = choice;
  const set = defaults?.model;
  const run = lastRun(known, choice);
  const model = emptyModel(known, choice);
  const cli = provider ? providerLabel(provider) : '';
  const saved = inherited && set?.level === 'Provider' ? 'Swarm' : set?.level;
  const level = saved ?? (cli || 'CLI');
  const hint = hintOf(cli, set, Boolean(run && !known?.defaults?.cliModel));
  if (!model) {
    return { label: `${level} default`, short: `${level} default`, hint };
  }

  const full = nameOf(provider, model, known, true);
  const name = full.replace(/^Claude /u, '');

  return {
    label: `${level} default (${full})`,
    short: `Default (${name.replace(/^GPT[- ]/u, '')})`,
    hint,
  };
};

/**
 * What the effort line says of its default, and who decides it.
 *
 * @param {object} effort - The default of the line
 * @param {string} effort.provider - Provider that runs, empty while unknown
 * @param {Preset | null | undefined} effort.set - What the settings give
 * @param {string} effort.level - The default level, empty when unknown
 * @param {string} effort.model - The model that runs, empty when unknown
 * @param {Catalogue | null | undefined} effort.known - The provider's models
 * @param {boolean} [effort.inherited] - The provider is the swarm's too
 * @param {boolean} [effort.overridden] - The provider's environment or
 * arguments set the level
 * @returns {{ chip: string, hint: string }} The default, named, and who
 * decides where its name does not say
 */
export const effortNote = ({
  provider,
  set,
  level,
  model,
  known,
  inherited,
  overridden,
}) => {
  const own = inherited ? 'Swarm' : 'Provider';
  if (overridden) {
    const hint = 'The provider’s environment or arguments set the level';

    return { chip: `${own} default`, hint };
  }

  if (set && !set.value) {
    const hint = 'Depends on the node that runs it';

    return { chip: `${set.level} default`, hint };
  }

  const cli = provider ? providerLabel(provider) : '';

  if (!level) {
    const hint = `${cli || 'The CLI'} chooses the level. The default level is unknown.`;

    return { chip: `${cli || 'CLI'} default`, hint };
  }

  if (set?.value === level) {
    const saved = set.level === 'Provider';

    return {
      chip: `${saved ? own : set.level} default (${level})`,
      hint: saved ? SET_HERE : '',
    };
  }

  const name = model ? ` for ${nameOf(provider, model, known)}` : '';

  return {
    chip: `${cli || 'CLI'} default (${level})`,
    hint: `The standard${name}, unless the login sets another`,
  };
};
