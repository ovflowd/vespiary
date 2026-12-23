/**
 * What a model or effort nobody chose comes to: the one a level of Vespiary's
 * settings gives, or the one the provider's CLI picks by itself, which only
 * its earlier runs can tell.
 */

import { providerLabel } from './format.mjs';
import { prettyModelName } from './model-choices.mjs';

/** @import { Catalogue } from './model-choices.mjs' */

/** @typedef {{ level: string, value?: string | null }} Preset */
/**
 * What the settings give, null where they leave it to the CLI. A `Node` level
 * without a value differs between the nodes.
 *
 * @typedef {{ model?: Preset | null, effort?: Preset | null }} Defaults
 */
/** @typedef {(known: Catalogue | null | undefined) => Defaults} DefaultsOf */

/**
 * @param {string} level - Where it is set
 * @param {string | null | undefined} value - What is set there
 * @returns {Preset | null} Null when nothing is
 */
const preset = (level, value) => (value ? { level, value } : null);

/**
 * An orchestrator takes only the model of its provider's settings.
 *
 * @type {DefaultsOf}
 */
export const orchestratorDefaults = known => ({
  model: preset('Provider', known?.defaults?.model),
});

/**
 * The swarm's own model comes after the provider's preferred one.
 *
 * @type {DefaultsOf}
 */
export const swarmDefaults = known => ({
  model: preset(
    'Provider',
    known?.preferredModels?.[0] ?? known?.defaults?.model
  ),
});

/**
 * What the queue gives a job whose project and node set nothing.
 *
 * @type {DefaultsOf}
 */
export const queueDefaults = known => {
  const { model, swarm } = known?.defaults ?? {};

  return {
    model:
      preset('Provider', known?.preferredModels?.[0]) ??
      preset('Swarm', swarm?.model) ??
      preset('Provider', model),
    effort: preset('Swarm', swarm?.effort),
  };
};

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
  const base = queueDefaults({
    efforts: [],
    models: [],
    ...known,
    defaults: {
      ...known?.defaults,
      swarm: provider === swarm.provider ? swarm : null,
    },
  });
  const override = overrides?.[provider];
  const project = typeof override === 'string' ? { model: override } : override;
  /** @type {any[]} */
  const nodes = (swarm.nodeModels ?? []).filter(
    (/** @type {any} */ row) =>
      row.provider === provider &&
      (!job.nodeAffinity || row.nodeId === job.nodeAffinity)
  );
  /** @param {'model' | 'effort'} field - What to resolve */
  const resolve = field => {
    const shared = base[field] ?? null;
    const set = nodes.map(row => preset('Node', row[field]) ?? shared);
    if (project?.[field]) {
      return preset('Project', project[field]);
    }
    if (job.nodeAffinity) {
      return set[0] ?? shared;
    }
    return set.every(item => item?.value === shared?.value)
      ? shared
      : { level: 'Node' };
  };

  return {
    model: resolve('model'),
    // A model chosen for the job rules out an inherited effort.
    effort: job.model ? null : resolve('effort'),
  };
};

/** What a reported id adds to the model's name: its date and its context size. */
const ID_EXTRAS = /(?:-\d{4}-?\d{2}-?\d{2})?(?:\[1m\])?$/u;

/**
 * A model as a default names it.
 *
 * @param {string} provider - Provider id
 * @param {string} id - Model id
 * @param {Catalogue | null | undefined} known - The provider's models
 * @returns {string} e.g. `Opus 5.6`
 */
const nameOf = (provider, id, known) => {
  const listed = known?.models.find(model => model.name === id)?.label;

  return (
    listed || prettyModelName(provider, id.replace(ID_EXTRAS, ''))
  ).replace(/^Claude /u, '');
};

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
    return set.value ? '' : 'Depends on the node that runs it';
  }
  if (!cli) {
    return '';
  }

  return ran ? `${cli} chose this in its last run` : `${cli} chooses`;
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
  const model = set ? set.value : run?.model;
  const own = set?.level ?? 'Provider';
  const level = inherited && own === 'Provider' ? 'Swarm' : own;
  const hint = hintOf(provider && providerLabel(provider), set, Boolean(run));
  if (!model) {
    return { label: `${level} default`, short: `${level} default`, hint };
  }

  const name = nameOf(provider, model, known);

  return {
    label: `${level} default (${name})`,
    short: `Default (${name.replace(/^GPT[- ]/u, '')})`,
    hint,
  };
};
