import { getProvider } from '#providers/registry.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  stampOf,
  testedStatus,
} from '../shared.mjs';
import {
  isLocalRuntime,
  listLocalRuntimes,
  refuseRuntimeRemoval,
  testLocalRuntime,
} from './local-models.mjs';

/** @import { TestDeps } from '../types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/models.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/**
 * @import {
 *   IntegrationAdapter,
 *   IntegrationStatus,
 *   IntegrationUser,
 *   LastTest,
 *   ListContext,
 * } from '../types.d.ts'
 */

const AUTH_TEXT = /** @type {Record<string, string>} */ ({
  api_key: 'API key',
  oauth_token: 'OAuth token',
  cli_login: 'CLI login',
});

/**
 * Whether an account has a sign-in: a CLI login its CLI can run, or an OAuth
 * token a guided flow mints (Claude's `setup-token`).
 *
 * @param {Account} account - The account
 * @returns {boolean} True when `accounts login` works for it
 */
const hasSignIn = account => {
  const login = getProvider(account.provider).login;

  if (!login) {
    return false;
  }

  return (
    account.authKind === 'cli_login' ||
    login.flows.some(flow => flow.authKind === account.authKind)
  );
};

/**
 * The orchestrators pinned to each account.
 *
 * @param {Settings['orchestrator']} orchestrator - The orchestrator section
 * @returns {Map<string, IntegrationUser[]>} The pins, by account id
 */
const pinsByAccount = orchestrator => {
  /** @type {Map<string, IntegrationUser[]>} */
  const pins = new Map();
  const pinned = [
    { id: 'main', account: orchestrator.account },
    ...orchestrator.instances,
  ];

  for (const { id, account } of pinned) {
    if (account) {
      pins.set(account, [
        ...(pins.get(account) ?? []),
        {
          kind: 'orchestrator',
          id,
          name: id,
          detachable: true,
        },
      ]);
    }
  }

  return pins;
};

/**
 * Whether an account works: disabled ones are left alone, an error from a run
 * or a test wins, then a passed test or a run that used it.
 *
 * @param {Account} account - The account
 * @param {LastTest | undefined} last - Its last test through the umbrella
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
const accountStatus = (account, last) => {
  if (!account.enabled) {
    return { status: 'disabled', detail: null };
  }

  if (account.lastError) {
    return { status: 'failing', detail: account.lastError };
  }

  if (
    testedStatus(last)?.status === 'ok' ||
    typeof account.lastVerifiedAt === 'number' ||
    account.lastUsedAt
  ) {
    return { status: 'ok', detail: null };
  }

  return { status: 'untested', detail: null };
};

/**
 * Lists the provider accounts and the local model runtimes in use.
 *
 * @param {Services} services - Accounts and settings
 * @param {ListContext} context - The last tests
 * @returns {ReturnType<IntegrationAdapter['list']>} The integrations
 */
const list = async (services, { tests }) => {
  const accounts = await services.accounts.list();
  const orchestrator = await services.settings.get('orchestrator');
  const pins = pinsByAccount(orchestrator);
  const found = accounts.map(account => {
    // A new key or token has a new fingerprint: a test of the old one is no
    // longer the account's.
    const stamp = stampOf([
      account.createdAt,
      account.authKind,
      account.secret.fingerprint ?? null,
    ]);
    const last = currentTest(tests, `agent:${account.id}`, stamp);
    const { status, detail } = accountStatus(account, last);

    return integration({
      hasSecret:
        account.authKind === 'oauth_token' ? account.secret.set : undefined,
      lastErrorClass: account.lastErrorClass,
      cooldownUntil: account.cooldownUntil,
      group: 'agent',
      ref: account.id,
      kind: account.provider,
      name: account.label,
      status,
      detail: joinDetail([
        `${getProvider(account.provider).label} ${AUTH_TEXT[account.authKind] ?? account.authKind}`,
        detail,
      ]),
      users: pins.get(account.id) ?? [],
      checkedAt: last?.at ?? account.lastErrorAt,
      signIn: hasSignIn(account),
      stamp,
    });
  });
  const runtimes = await listLocalRuntimes(services, tests);

  return [...found, ...runtimes];
};

/**
 * Unpins orchestrators from an account: they pick one by weight again.
 *
 * @param {Services} services - The settings
 * @param {IntegrationUser[]} users - The pinned orchestrators
 * @param {{ by: string }} options - Who changes the settings
 * @returns {Promise<void>}
 */
const detach = async (services, users, { by }) => {
  const ids = new Set(users.map(user => user.id));

  if (ids.size === 0) {
    return;
  }

  const { value: orchestrator, version: expectedVersion } =
    await services.settings.entry('orchestrator');

  await services.settings.update(
    'orchestrator',
    {
      account: ids.has('main') ? null : orchestrator.account,
      instances: orchestrator.instances.map(
        (/** @type {Settings['orchestrator']['instances'][number]} */ item) =>
          ids.has(item.id) ? { ...item, account: null } : item
      ),
    },
    // Written back whole: refused when somebody saved others meanwhile.
    { by, expectedVersion }
  );
};

/** @type {IntegrationAdapter} */
export const agentIntegrations = {
  group: 'agent',
  removeAction: 'account.delete',
  list,

  /**
   * Runs the provider's account check, or asks a runtime's server.
   *
   * @param {TestDeps} deps - Services and fetch
   * @param {string} ref - The account id or runtime
   * @returns {ReturnType<IntegrationAdapter['test']>} The outcome
   */
  async test(deps, ref) {
    if (isLocalRuntime(ref)) {
      return testLocalRuntime(deps, ref);
    }

    const result = await deps.services.accounts.test(ref);

    return {
      ok: result.ok,
      detail: result.detail ?? (result.ok ? 'the provider accepted it' : ''),
    };
  },

  detach,

  /**
   * Deletes an account and its secret.
   *
   * @param {Services} services - The accounts
   * @param {string} ref - The account id or runtime
   * @returns {Promise<void>}
   */
  async remove(services, ref) {
    if (isLocalRuntime(ref)) {
      refuseRuntimeRemoval(ref);
    }

    await services.accounts.remove(ref);
  },
};
