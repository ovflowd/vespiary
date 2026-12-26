import { api } from './api.mjs';
import { providerModelsVersion } from './provider-models.mjs';
import { loadSection } from './settings.mjs';
import { useResource } from './use-resource.mjs';

/** @typedef {{name:string,disabledEfforts?:Record<string,string>,defaultEffort?:string,label?:string,description?:string,disabledReason?:string,efforts?:string[],context?:number|null}} Choice */
/** @typedef {{model?:string|null,effort?:string|null,effortOverride?:boolean,swarm?:{model?:string|null,effort?:string|null}|null,lastRuns?:{accountId:string|null,model:string}[]}} KnownDefaults */
/** @typedef {{provider?:string,defaultEffort?:string,models:Choice[],efforts:string[],preferredModels?:string[],defaults?:KnownDefaults}} Catalogue */
/** @import { DefaultsOf } from './default-model.mjs' */

const LATEST_COUNT = 5;

/** What a reported id adds to the model's name: its date and its context size. */
export const ID_EXTRAS = /(?:-\d{4}-?\d{2}-?\d{2})?(?:\[1m\])?$/u;

/**
 * @param {Catalogue|null|undefined} list - The provider's models
 * @param {string} id - Id as chosen, or as a run reported it
 * @returns {Choice|undefined} Its row, if listed
 */
export const modelRow = (list, id) =>
  list?.models.find(model => model.name === id) ??
  list?.models.find(model => model.name === id.replace(ID_EXTRAS, ''));

/**
 * Split before searching so a match never changes groups. Saved custom IDs
 * stay selectable even when discovery omits them.
 * @param {Catalogue|undefined} list - Catalogue in provider order
 * @param {string} value - Current ID
 * @param {string} query - Filter
 * @returns {{label:string,models:Choice[]}[]} Nonempty groups
 */
export const modelGroups = (list, value, query) => {
  const rows = new Map(list?.models.map(model => [model.name, model]));
  for (const name of [...(list?.preferredModels ?? []), value]) {
    if (name && !rows.has(name)) {
      rows.set(name, { name });
    }
  }
  const models = [...rows.values()];
  const search = query.trim().toLowerCase();
  return [
    { label: 'Latest', models: models.slice(0, LATEST_COUNT) },
    { label: 'Older', models: models.slice(LATEST_COUNT) },
  ]
    .map(group => ({
      ...group,
      models: group.models.filter(model =>
        [model.name, model.label, model.description].some(text =>
          text?.toLowerCase().includes(search)
        )
      ),
    }))
    .filter(group => group.models.length);
};

/**
 * Keep the requested effort when possible and avoid increasing it on a switch.
 * @param {Catalogue|undefined} list - Provider capabilities
 * @param {string} model - Destination ID
 * @param {string} level - Current effort
 * @returns {string} A supported effort or the default
 */
export const modelEffort = (list, model, level) => {
  const state = display(list, model, level);
  const levels = new Set(state.levels.filter(item => !state.disabled[item]));
  if (levels.has(level)) {
    return level;
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  return (
    order
      .slice(0, Math.max(0, order.indexOf(level)))
      .findLast(item => levels.has(item)) ?? ''
  );
};

/**
 * Restrict installed models to the selected node when one is pinned.
 * @param {string} provider - Empty for swarm default
 * @param {string} node - Optional node affinity
 * @param {boolean} refresh - Ask for fresh discovery
 * @param {string|null} [accountId] - Pinned account
 * @returns {Promise<Catalogue>} Choices
 */
export const choices = async (provider, node, refresh, accountId) => {
  let id = provider;
  if (!id) {
    const swarm = await loadSection('swarm');
    id = swarm.value.provider;
  }
  const local = ['ollama', 'mlx'].includes(id);
  const query = new URLSearchParams();
  if (refresh) {
    query.set('refresh', '1');
  }
  if (accountId) {
    query.set('account', accountId);
  }
  const [info, cluster] = await Promise.all([
    api
      .get(
        `/providers/${encodeURIComponent(id)}/models${query.size ? `?${query}` : ''}`
      )
      .catch(() => null),
    local
      ? api
          .get(node ? `/models?node=${encodeURIComponent(node)}` : '/models')
          .catch(() => null)
      : null,
  ]);
  return combine(info ?? {}, cluster ?? {}, node, id);
};

/**
 * @param {any} info - Provider models
 * @param {any} cluster - Marketplace installations
 * @param {string} node - Affinity
 * @param {string} id - Provider
 * @returns {Catalogue} Merged listing
 */
const combine = (info, cluster, node, id) => {
  const local = ['ollama', 'mlx'].includes(id);
  const models = new Map();
  if (!local || !node) {
    for (const model of info.models ?? []) {
      models.set(model.name, model);
    }
  }
  for (const entry of cluster.nodes ?? []) {
    if (node && entry.node.id !== node) {
      continue;
    }
    for (const runtime of entry.runtimes ?? []) {
      if (runtime.runtime === id) {
        for (const model of runtime.models) {
          models.set(model.name, model);
        }
      }
    }
  }
  return {
    provider: id,
    defaultEffort: info.defaultEffort,
    preferredModels: info.preferredModels,
    defaults: info.defaults,
    efforts: info.efforts ?? [],
    models: [...models.values()],
  };
};

/**
 * Custom ids have no catalogue row. Mirror the exclusions in config/effort,
 * never adding levels the provider did not advertise.
 * @param {Catalogue|undefined} list - Provider defaults
 * @param {string} value - Custom id
 * @returns {string[]} Permitted fallback levels
 */
const fallbackLevels = (list, value) => {
  const levels = list?.efforts ?? [];
  if (list?.provider === 'codex' && /^gpt-4/i.test(value)) {
    return [];
  }
  if (list?.provider !== 'claude') {
    return levels;
  }
  if (/haiku-4|claude-3|sonnet-4-5/i.test(value)) {
    return [];
  }
  if (/opus-4-5/i.test(value)) {
    return levels.filter(level => ['low', 'medium', 'high'].includes(level));
  }
  return /(?:opus|sonnet)-4-6/i.test(value)
    ? levels.filter(level => level !== 'xhigh')
    : levels;
};

/**
 * The level a choice without one runs at: what the settings give comes before
 * what the CLI does by itself.
 *
 * @param {Catalogue|undefined} list - Discovered capabilities, with the level
 * of the settings as `defaultEffort`
 * @param {string} value - Selected id
 * @param {string} level - Current effort
 * @param {string} [stands] - The model an empty id stands for, if known
 * @returns {{levels:string[],disabled:Record<string,string>,defaultLevel:string,chosen:boolean,index:number}} Visible choices, the default empty when
 * nothing on the line is it
 */
export const display = (list, value, level, stands = '') => {
  const selected = list?.models.find(m => m.name === value);
  const levels = selected?.efforts ?? fallbackLevels(list, value);
  const disabled = { ...selected?.disabledEfforts };
  const available = levels.filter(item => !disabled[item]);
  /**
   * @param {(string|undefined)[]} options - Levels by preference
   * @returns {string} The first available candidate, or an empty string when none match.
   */
  const first = (...options) =>
    options.find(item => item && available.includes(item)) ?? '';
  const set = first(list?.defaultEffort);
  const defaultLevel =
    set || first(modelRow(list, value || stands)?.defaultEffort);
  const chosen = first(level);
  return {
    levels: available.length ? levels : [],
    disabled,
    defaultLevel,
    chosen: Boolean(chosen),
    index: Math.max(
      0,
      levels.indexOf(chosen || defaultLevel || first('medium', available[0]))
    ),
  };
};

/**
 * @param {{open:boolean,accountId?:string|null,catalogue?:Catalogue,provider:string,node:string,refresh:number,value:string,level:string,defaults?:DefaultsOf,known:Catalogue|null,stands?:(known:Catalogue|null|undefined,given:ReturnType<DefaultsOf>)=>string}} state - Picker state, what other labels know of the provider and
 * which model an empty choice comes to
 * @returns {ReturnType<typeof shownFor> & {list?:Catalogue,loading:boolean,given:ReturnType<DefaultsOf>,stands:string}} Available controls and what the settings give
 */
export const useListing = ({
  open,
  accountId,
  catalogue,
  provider,
  node,
  refresh,
  value,
  level,
  defaults,
  known,
  stands,
}) => {
  const saved = providerModelsVersion.value;
  const { data, loading } = useResource(async () => {
    if (!open || catalogue) {
      return undefined;
    }
    const result = await choices(provider, node, refresh > 0, accountId);
    return { provider, node, accountId, result };
  }, [open, provider, node, accountId, refresh, Boolean(catalogue), saved]);
  const current =
    data &&
    data.provider === provider &&
    data.node === node &&
    data.accountId === accountId;
  const discovered = current ? data.result : undefined;
  const listed = catalogue ? { provider, ...catalogue } : discovered;
  const info = listed ?? known;
  const given = settled(info, defaults?.(info, value) ?? {});
  const list = withSetLevel(listed, given);
  const empty = value ? '' : (stands?.(info, given) ?? '');
  return {
    list,
    given,
    stands: empty,
    loading: !catalogue && loading,
    ...shownFor(list, { value, level, stands: empty, given }),
  };
};

/**
 * A level the provider's environment or arguments set beats the saved one, so
 * none is shown.
 *
 * @param {Catalogue|null|undefined} info - The provider's defaults
 * @param {ReturnType<DefaultsOf>} given - What the settings give
 * @returns {ReturnType<DefaultsOf>} What a run gets of it
 */
const settled = (info, given) =>
  info?.defaults?.effortOverride ? { ...given, effort: null } : given;

/**
 * @param {Catalogue|undefined} listed - Discovered capabilities
 * @param {ReturnType<DefaultsOf>} given - What the settings give
 * @returns {Catalogue|undefined} With the settings' level as its default
 */
const withSetLevel = (listed, given) => {
  const defaultEffort = given.effort?.value;
  return listed && defaultEffort ? { ...listed, defaultEffort } : listed;
};

/**
 * @param {Catalogue|undefined} list - Capabilities and the settings' level
 * @param {{value:string,level:string,stands:string,given:ReturnType<DefaultsOf>}} choice - What is chosen, and what else would run
 * @returns {ReturnType<typeof display> & {named:string}} The effort line, and
 * the default's name, known even where the line lacks it
 */
const shownFor = (list, { value, level, stands, given }) => {
  // A model the settings give also says which levels there are.
  const model = value || (given.model?.value ?? '');
  const shown = display(list, model, level, value || stands);
  // Nodes that differ have no level that is the default.
  if (given.effort && !given.effort.value) {
    return { ...shown, defaultLevel: '', named: '' };
  }
  const own = modelRow(list, value || stands)?.defaultEffort ?? '';
  return { ...shown, named: shown.defaultLevel || own };
};

const families = new Map([
  ['gpt', 'GPT'],
  ['mlx', 'MLX'],
  ['llama', 'Llama'],
  ['qwen', 'Qwen'],
  ['deepseek', 'DeepSeek'],
  ['claude', 'Claude'],
  ['grok', 'Grok'],
]);

/**
 * Format catalogue IDs without changing the value sent to the provider.
 * @param {string} provider - Agent id
 * @param {string} id - Model id or alias
 * @returns {string} Display name
 */
export const prettyModelName = (provider, id) => {
  const name =
    provider === 'claude' && /^(opus|sonnet|haiku|fable)\b/i.test(id)
      ? `claude-${id}`
      : id;
  return name
    .replace(/^(claude-\w+|gpt)-(\d+)-(\d+)\b/i, '$1-$2.$3')
    .split(/[-_: /]+/)
    .map(word =>
      word
        .replace(
          /^[a-z]+/i,
          part =>
            families.get(part.toLowerCase()) ??
            part[0].toUpperCase() + part.slice(1)
        )
        .replace(/(\d)b$/i, '$1B')
    )
    .join(' ')
    .replace(/^GPT (?=\d)/, 'GPT-');
};
