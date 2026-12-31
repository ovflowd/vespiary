import { z } from 'zod';

import { conflict, invalid, notFound } from '#core/errors.mjs';
import { withTimeout } from '#core/schedule.mjs';
import { withoutChatIdentities } from '#services/chat-identities.mjs';
import { readyForUse } from '#services/terms.mjs';

import {
  AMBIGUOUS_CODE,
  IN_USE_CODE,
  INTEGRATION_GROUPS,
  INTEGRATION_ID,
  TEST_TIMEOUT_MS,
  TESTS_NAMESPACE,
} from './constants.mjs';
import { agentIntegrations } from './kinds/agent.mjs';
import { chatIntegrations } from './kinds/chat.mjs';
import { ciIntegrations } from './kinds/ci.mjs';
import { fileIntegrations } from './kinds/file.mjs';
import { gitIntegrations } from './kinds/git.mjs';
import { detailLine, isNotHere } from './shared.mjs';

/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   Integration,
 *   IntegrationAdapter,
 *   IntegrationGroup,
 *   IntegrationUser,
 *   LastTest,
 *   ListedIntegration,
 *   RemoveOptions,
 *   TestDeps,
 * } from './types.d.ts'
 */

/** @type {Record<IntegrationGroup, IntegrationAdapter>} */
const ADAPTERS = {
  agent: agentIntegrations,
  git: gitIntegrations,
  file: fileIntegrations,
  ci: ciIntegrations,
  chat: chatIntegrations,
};

const lastTest = z.object({
  ok: z.boolean(),
  detail: z.string(),
  at: z.number(),
  stamp: z.string(),
});

/**
 * Splits an integration id into its group and the id in its own service.
 *
 * @param {string} id - `<group>:<id or name>`, such as `git:ga_01…`
 * @returns {{ group: IntegrationGroup, ref: string }} Its parts
 * @throws {VespiaryError} E_INVALID for anything else
 */
const parseIntegrationId = id => {
  const match = INTEGRATION_ID.exec(id);

  if (!match) {
    throw invalid(
      `${JSON.stringify(id)} is not an integration id: <group>:<id>, the group one of ${INTEGRATION_GROUPS.join(', ')}`
    );
  }

  return {
    group: /** @type {IntegrationGroup} */ (match[1]),
    ref: /** @type {string} */ (match[2]),
  };
};

/**
 * The outcome of every integration's last test through the umbrella.
 *
 * @param {Services} services - The kv store
 * @returns {Promise<Map<string, LastTest>>} The tests, by integration id
 */
const lastTests = async services => {
  const keys = await services.kv.keys(TESTS_NAMESPACE);
  /** @type {Map<string, LastTest>} */
  const tests = new Map();

  for (const key of keys) {
    const value = await services.kv.get(TESTS_NAMESPACE, key);
    const parsed = lastTest.safeParse(value);

    if (parsed.success) {
      tests.set(key, parsed.data);
    }
  }

  return tests;
};

/**
 * Every integration, or one group's, as the groups list them.
 *
 * @param {Services} services - The services
 * @param {{ group?: IntegrationGroup, now: number }} query - The group, and
 * the time
 * @returns {Promise<ListedIntegration[]>} The integrations, by group
 */
const collect = async (services, { group, now }) => {
  const tests = await lastTests(services);
  /** @type {ListedIntegration[]} */
  const found = [];

  for (const name of group ? [group] : INTEGRATION_GROUPS) {
    const listed = await ADAPTERS[name].list(services, { tests, now });

    found.push(...listed);
  }

  return found;
};

/**
 * An integration as callers see it: the stamp only matters to its tests.
 *
 * @param {ListedIntegration} listed - The integration as its group lists it
 * @returns {Integration} The integration
 */
const shown = ({ stamp: _stamp, ...rest }) => rest;

/**
 * Every integration, or one group's, from the services that own them.
 *
 * @param {Services} services - The services
 * @param {{ group?: IntegrationGroup, now: number }} query - The group, and
 * the time
 * @returns {Promise<Integration[]>} The integrations, by group
 */
export const listIntegrations = async (services, query) => {
  const found = await collect(services, query);

  return found.map(shown);
};

/**
 * What a removal or a test names an integration by: its kind and name, since
 * names repeat across kinds (`claude/default` and `codex/default`).
 *
 * @param {Integration} found - The integration
 * @returns {string} `<id> (<kind>/<name>)`
 */
export const describeIntegration = found =>
  `${found.id} (${found.kind}/${found.name})`;

/** Groups only admins see: runner pools are admin-only everywhere else. */
const ADMIN_GROUPS = new Set(['ci']);

/** Users only admins see named, for the same reason. */
const ADMIN_USERS = new Set(['runner-pool']);

/**
 * What a reader who is not an admin may see of the integrations: no runner
 * pools, and no pool's name among an integration's users. `usedBy` still
 * counts them, so the reader knows something uses it.
 *
 * @param {Integration[]} integrations - The integrations
 * @param {string} role - The caller's role
 * @returns {Integration[]} What the caller sees
 */
export const visibleTo = (integrations, role) =>
  role === 'admin'
    ? integrations
    : integrations
        .filter(item => !ADMIN_GROUPS.has(item.group))
        .map(item => ({
          ...withoutChatIdentities(item),
          users: item.users.filter(user => !ADMIN_USERS.has(user.kind)),
        }));

/**
 * One integration by id, or by its name, alone or after its kind. A name that
 * fits several is refused rather than guessed: removing the wrong account
 * deletes its credential.
 *
 * @param {Services} services - The services
 * @param {string} id - `<group>:<id>`, `<group>:<name>` or
 * `<group>:<kind>/<name>`
 * @param {number} now - The time
 * @returns {Promise<ListedIntegration>} The integration
 * @throws {VespiaryError} E_NOT_FOUND when there is none, E_CONFLICT when the
 * name fits several
 */
const find = async (services, id, now) => {
  const { group, ref } = parseIntegrationId(id);
  const listed = await collect(services, { group, now });
  const exact = listed.find(item => item.ref === ref);

  if (exact) {
    return exact;
  }

  const named = listed.filter(
    item => item.name === ref || `${item.kind}/${item.name}` === ref
  );

  if (named.length > 1) {
    throw conflict(
      `${id} could be any of ${named.map(describeIntegration).join(', ')}: name it by its id${ref.includes('/') ? '' : ' or as <kind>/<name>'}`,
      { code: AMBIGUOUS_CODE, ids: named.map(item => item.id) }
    );
  }

  const [found] = named;

  if (!found) {
    throw notFound(`integration ${id} not found`);
  }

  return found;
};

/**
 * One integration by id, or by its name, alone or after its kind.
 *
 * @param {Services} services - The services
 * @param {string} id - `<group>:<id>`, `<group>:<name>` or
 * `<group>:<kind>/<name>`
 * @param {number} now - The time
 * @returns {Promise<Integration>} The integration
 * @throws {VespiaryError} E_NOT_FOUND when there is none, E_CONFLICT when the
 * name fits several
 */
export const getIntegration = async (services, id, now) => {
  const found = await find(services, id, now);

  return shown(found);
};

/**
 * Runs an integration's own test and keeps the outcome, so the list shows it.
 * A test that throws or takes too long failed; one that cannot run on this
 * node throws.
 *
 * @param {TestDeps} deps - Services and what the tests reach
 * @param {string} id - The integration
 * @returns {Promise<Omit<LastTest, 'stamp'> & { integration: Integration }>} The outcome
 * and the integration as it now stands
 */
export const testIntegration = async (deps, id) => {
  const found = await find(deps.services, id, deps.now());
  const { kind, ref } = found;
  const prior = await deps.services.kv.get(
    'integration.terms',
    `${kind}:${ref}`
  );
  if (prior) {
    const ready = await readyForUse(deps.services.kv, kind, ref);
    if (!ready) {
      throw conflict('Review the integration terms in the dashboard');
    }
  }
  let outcome;

  try {
    outcome = await withTimeout(
      ADAPTERS[found.group].test(deps, found.ref),
      TEST_TIMEOUT_MS
    );
  } catch (error) {
    if (isNotHere(error)) {
      throw error;
    }

    outcome = { ok: false, detail: /** @type {Error} */ (error).message };
  }

  outcome ??= { ok: false, detail: 'the test timed out' };

  // The stamp from before the test: a change while it ran makes it stale.
  const last = {
    ok: outcome.ok,
    detail: detailLine(outcome.detail) ?? '',
    at: deps.now(),
    stamp: found.stamp,
  };

  await deps.services.kv.set(TESTS_NAMESPACE, found.id, last);

  const integration = await getIntegration(deps.services, found.id, last.at);

  return { ok: last.ok, detail: last.detail, at: last.at, integration };
};

/**
 * Why a removal is refused, and what would let it through.
 *
 * @param {Integration} found - The integration
 * @param {IntegrationUser[]} blocking - The users that stop it
 * @param {boolean} force - Whether `--force` was given
 * @returns {string} The message
 */
const inUseMessage = (found, blocking, force) => {
  const named = blocking
    .map(user => `${user.kind.replaceAll('-', ' ')} ${user.name}`)
    .join(', ');
  const fixed = blocking.filter(user => !user.detachable);

  const what = describeIntegration(found);

  if (force) {
    return `${what} is used by ${named}, which --force cannot detach: remove or move them first`;
  }

  if (fixed.length === 0) {
    return `${what} is used by ${named}: --force detaches them`;
  }

  return `${what} is used by ${named}: remove or move ${fixed.map(user => user.name).join(', ')} first${fixed.length < blocking.length ? ', then --force detaches the rest' : ''}`;
};

/**
 * Removes an integration through its own service. Refused while anything
 * uses it; `force` detaches what can be detached first, and still refuses
 * when something cannot be.
 *
 * @param {Services} services - The services
 * @param {string} id - The integration
 * @param {RemoveOptions & { now: number }} options - Whether to detach its
 * users, who removes it and the time
 * @returns {Promise<{ removed: Integration, action: string, detached: IntegrationUser[] }>}
 * What was removed, the audit action its group writes for that, and what was
 * detached from it
 */
export const removeIntegration = async (services, id, options) => {
  const found = await getIntegration(services, id, options.now);
  const attached = found.users.filter(user => !user.fallback);
  const blocking = attached.filter(user => !options.force || !user.detachable);

  if (blocking.length > 0) {
    throw conflict(inUseMessage(found, blocking, options.force), {
      code: IN_USE_CODE,
      users: attached,
    });
  }

  const adapter = ADAPTERS[found.group];

  if (attached.length > 0) {
    await adapter.detach(services, attached, options);
  }

  await adapter.remove(services, found.ref, options);
  await services.kv.delete(TESTS_NAMESPACE, found.id);

  return {
    removed: found,
    action: adapter.removeAction,
    detached: attached,
  };
};
