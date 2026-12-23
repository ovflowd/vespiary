import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { hasErrorCode, invalid } from '#core/errors.mjs';
import { localFetch, serverOf } from '#providers/local/local-fetch.mjs';
import { localModelName } from '#providers/local/models.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  stampOf,
  testedStatus,
} from '../shared.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   IntegrationUser,
 *   LastTest,
 *   ListedIntegration,
 *   TestDeps,
 *   TestOutcome,
 * } from '../types.d.ts'
 */

/**
 * Whether an agent integration's ref is a local model runtime rather than an
 * account: runtimes need no account, so the provider id is their id.
 *
 * @param {string} ref - The ref
 * @returns {ref is 'ollama' | 'mlx'} True for `ollama` and `mlx`
 */
export const isLocalRuntime = ref =>
  /** @type {readonly string[]} */ (LOCAL_PROVIDER_IDS).includes(ref);

/**
 * The roles that run on a provider: the orchestrators, swarm jobs and
 * reviews. A runtime that loses them leaves those roles with nothing to run.
 *
 * @param {Settings} settings - Every settings section
 * @param {string} provider - The provider
 * @returns {IntegrationUser[]} The roles
 */
const rolesOf = (settings, provider) => {
  const { orchestrator, swarm } = settings;
  /** @type {IntegrationUser[]} */
  const users = [];
  /**
   * Adds a role.
   *
   * @param {string} id - The role
   * @param {string} name - What people call it
   */
  const add = (id, name) => {
    users.push({ kind: 'role', id, name, detachable: false });
  };

  if (orchestrator.provider === provider) {
    add('orchestrator:main', 'orchestrator main');
  }

  for (const instance of orchestrator.instances) {
    if (instance.provider === provider) {
      add(`orchestrator:${instance.id}`, `orchestrator ${instance.id}`);
    }
  }

  if (swarm.provider === provider) {
    add('swarm', 'swarm jobs');
  }

  if (swarm.review.provider === provider) {
    add('review', 'reviews');
  }

  return users;
};

/**
 * The local model runtimes set up here: those with a model, and those a role
 * runs on. The others are only defaults nobody chose.
 *
 * @param {Services} services - The settings
 * @param {ReadonlyMap<string, LastTest>} tests - The last tests, by id
 * @returns {Promise<ListedIntegration[]>} The runtimes
 */
export const listLocalRuntimes = async (services, tests) => {
  const settings = await services.settings.getAll();
  /** @type {ListedIntegration[]} */
  const found = [];

  for (const id of LOCAL_PROVIDER_IDS) {
    const runtime = LOCAL_RUNTIMES[id];
    const config = settings.providers[id];
    const model = localModelName(runtime, config.model);
    const users = rolesOf(settings, id);

    if (!model && users.length === 0) {
      continue;
    }

    // The test asked this address for this model; another one is untested.
    const stamp = stampOf([config.url, model]);
    const last = currentTest(tests, `agent:${id}`, stamp);
    const tested = testedStatus(last);
    const status = config.enabled ? (tested?.status ?? 'untested') : 'disabled';

    found.push(
      integration({
        group: 'agent',
        ref: id,
        kind: id,
        name: runtime.label,
        status,
        detail: joinDetail([
          config.url,
          model ? `model ${model}` : 'no model set',
          status === 'failing' && tested?.detail,
        ]),
        users,
        checkedAt: last?.at ?? null,
        removable: false,
        stamp,
      })
    );
  }

  return found;
};

/**
 * Asks this node's server of a runtime for its models, and checks the
 * configured model is among them.
 *
 * @param {TestDeps} deps - The settings and fetch
 * @param {'ollama' | 'mlx'} id - The runtime
 * @returns {Promise<TestOutcome>} What the server said
 */
export const testLocalRuntime = async (deps, id) => {
  const runtime = LOCAL_RUNTIMES[id];
  const providers = await deps.services.settings.get('providers');
  const config = providers[id];
  const model = localModelName(runtime, config.model);
  let names;

  try {
    const server = serverOf(runtime, config);
    const fetcher = deps.localFetch ?? localFetch(server);
    const models = await runtime.listModels(server.url, fetcher);

    names = models.map(entry => entry.name);
  } catch (error) {
    const { message } = /** @type {Error} */ (error);

    return {
      ok: false,
      detail: hasErrorCode(error, 'E_CONFLICT')
        ? message
        : `${config.url} does not answer on this node: ${message}`,
    };
  }

  if (model && !names.includes(model)) {
    return {
      ok: false,
      detail: `${config.url} answers, but has no model ${model} (${names.length} others)`,
    };
  }

  return {
    ok: true,
    detail: `${config.url} answers on this node with ${names.length} model(s)`,
  };
};

/**
 * Refuses to remove a runtime: it ships with Vespiary and has no record.
 *
 * @param {'ollama' | 'mlx'} id - The runtime
 * @returns {never} Always throws
 */
export const refuseRuntimeRemoval = id => {
  throw invalid(
    `${LOCAL_RUNTIMES[id].label} ships with Vespiary: turn it off with \`vespiary config set providers.${id}.enabled false\``
  );
};
