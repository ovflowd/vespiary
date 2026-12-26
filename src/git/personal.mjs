import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import { accountFor, nameFor } from '#services/git-personal.mjs';
import { hostName } from '#services/git.mjs';
import { may } from '#services/permissions.mjs';

import { cliHealth } from './cli-tokens.mjs';
import { KNOWN_HOSTS } from './constants.mjs';
import { httpsToken } from './credentials.mjs';
import {
  askHost,
  assertSameUser,
  canAsk,
  failedCheck,
} from './host-identity.mjs';
import { accountInput } from './inputs.mjs';
import { keyTools } from './keys.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Identity } from './host-identity.mjs' */
/** @import { AccountMethod } from './types.d.ts' */
/**
 * @import {
 *   GitAccountRecord,
 *   GitCheck,
 *   HostDeps,
 *   HostType,
 * } from './types.d.ts'
 */

/** @typedef {{ services: Services, host: HostDeps }} PersonalDeps */
/** @typedef {{ host: string, hostType: HostType, apiUrl: string | null }} OwnHost */

const label = z.string().trim().min(1).max(64);
const credential = z.string().trim().min(1).max(32_768);

/** One key and nothing around it: ssh-keygen ignores what follows its end. */
const oneKey = credential.regex(
  /^-----BEGIN [A-Z ]+-----(?:(?!-----)[\s\S])+-----END [A-Z ]+-----$/,
  'paste one private key, from its BEGIN line to its END line'
);

/**
 * `POST /auth/profile/git/accounts`. What a host is and where its API answers
 * is Vespiary's to say, so nobody has a server of their own confirm an address
 * as GitHub would. An SSH key is made here unless one is given.
 */
export const connectBody = z
  .strictObject({
    label,
    host: hostName,
    method: z.enum(['token', 'ssh']),
    token: credential.optional(),
    privateKey: oneKey.optional(),
  })
  .refine(body => (body.method === 'token') === (body.token !== undefined), {
    message: 'enter the token',
    path: ['token'],
  })
  .refine(body => body.method === 'ssh' || body.privateKey === undefined, {
    message: 'only an SSH account takes a key',
    path: ['privateKey'],
  });

/** `POST /auth/profile/git/device`: a sign-in with gh or glab. */
export const signInBody = z.strictObject({ label, host: hostName });

/** `PATCH /auth/profile/git/accounts/:id`: a new token, or the default. */
export const renewBody = z
  .strictObject({
    token: credential.optional(),
    default: z.literal(true).optional(),
  })
  .refine(body => (body.token === undefined) !== (body.default === undefined), {
    message: 'give a new token, or make it the default',
  });

/** `PATCH /auth/profile/git/profiles/:id`. */
export const nameDefaultBody = z.strictObject({ default: z.literal(true) });

/**
 * The services with the Git accounts of one person in the place of
 * Vespiary's.
 *
 * @template {Pick<Services, 'git'>} T
 * @param {T} services - The services
 * @param {string} personId - The person
 * @returns {T} Those a sign-in or a test of theirs may use
 */
export const servicesOf = (services, personId) => ({
  ...services,
  git: /** @type {any} */ ({
    ...services.git.of(personId),
    of: services.git.of,
  }),
});

/**
 * The hosts a person can connect to: GitHub, GitLab and every host Vespiary
 * itself has an account for, with the type and API its owners gave it.
 *
 * @param {Pick<Services, 'git'>} services - Vespiary's accounts
 * @returns {Promise<OwnHost[]>} The hosts, by name
 */
export const ownHosts = async services => {
  const accounts = await services.git.listAccounts();
  /** @type {Map<string, OwnHost>} */
  const hosts = new Map();

  for (const [host, { type }] of Object.entries(KNOWN_HOSTS)) {
    hosts.set(host, {
      host,
      hostType: /** @type {HostType} */ (type),
      apiUrl: null,
    });
  }

  for (const { host, hostType, apiUrl } of accounts.toSorted(
    (a, b) => Number(b.isDefault) - Number(a.isDefault)
  )) {
    if (!hosts.has(host)) {
      hosts.set(host, { host, hostType, apiUrl });
    }
  }

  return [...hosts.values()];
};

/**
 * One of those hosts.
 *
 * @param {Pick<Services, 'git'>} services - Vespiary's accounts
 * @param {string} name - Its name
 * @returns {Promise<OwnHost>} The host
 */
export const ownHost = async (services, name) => {
  const hosts = await ownHosts(services);
  const host = hosts.find(item => item.host === name);

  if (!host) {
    throw invalid(
      `${name} is not on the list: an owner has to add a Git account of Vespiary's for it first`
    );
  }

  return host;
};

/**
 * Whether anybody else here can start work or talk to the orchestrator. Jobs
 * are not walled off from each other, so whoever connects an account is told.
 *
 * @param {Pick<Services, 'people'>} services - The people
 * @param {string} personId - Who asks
 * @returns {Promise<boolean>} True when somebody can
 */
const othersMayWork = async (services, personId) => {
  const people = await services.people.list();

  return people.some(
    person =>
      person.id !== personId &&
      /** @type {const} */ (['ask', 'request', 'queue']).some(action =>
        may(person, action)
      )
  );
};

/**
 * A person's account as they see it: never its secret.
 *
 * @param {GitAccountRecord} account - The account
 * @param {boolean} isDefault - Whether their jobs use it on its host
 * @returns {{ id: string; label: string; host: string; hostType: HostType; method: AccountMethod; login: string | null; publicKey: string | null; expiresAt: number | null; check: GitCheck | null; emails: string[]; isDefault: boolean; }} The account without its secret.
 */
export const ownAccountView = (account, isDefault) => ({
  id: account.id,
  label: account.label,
  host: account.host,
  hostType: account.hostType,
  method: account.method,
  login: account.lastCheck?.login ?? null,
  publicKey: account.publicKey,
  expiresAt: account.method === 'cli' ? null : account.expiresAt,
  check: account.lastCheck,
  emails: account.emails ?? [],
  isDefault,
});

/**
 * What a person stored for Git, and what they can connect.
 *
 * @param {Services} services - The accounts and people
 * @param {string} personId - The person
 * @returns {Promise<{ accounts: { id: string; label: string; host: string; hostType: HostType; method: AccountMethod; login: string | null; publicKey: string | null; expiresAt: number | null; check: GitCheck | null; emails: string[]; isDefault: boolean; }[]; profiles: { id: string; name: string; email: string; account: string | null; onlyOn: string | null; confirmed: boolean; isDefault: boolean; }[]; hosts: { host: string; hostType: HostType; }[]; shared: boolean; }>} The person's accounts and profiles, and the hosts they can connect.
 */
export const ownGit = async (services, personId) => {
  const git = services.git.of(personId);
  const accounts = await git.ownAccounts();
  const names = await git.ownNames();
  const hosts = await ownHosts(services);
  const shared = await othersMayWork(services, personId);

  return {
    accounts: accounts.map(account =>
      ownAccountView(account, accountFor(accounts, account.host) === account)
    ),
    profiles: names.map(name => ({
      id: name.profile.id,
      name: name.profile.userName,
      email: name.profile.userEmail,
      account: name.profile.accountId,
      onlyOn: name.onlyOn,
      confirmed: name.confirmed,
      isDefault: nameFor(names, name.onlyOn) === name,
    })),
    hosts: hosts.map(({ host, hostType }) => ({ host, hostType })),
    shared,
  };
};

/**
 * What to store of a new account, once its host accepted the credential.
 *
 * @param {PersonalDeps} deps - The accounts and the host
 * @param {z.output<typeof connectBody>} body - The request
 * @returns {Promise<{ input: any, identity: Identity | null }>} The account and
 * whose it is, if its host can be asked
 */
export const prepareAccount = async (deps, body) => {
  const { token, privateKey, method } = body;
  const target = await ownHost(deps.services, body.host);
  const identity = await (canAsk({ ...target, method })
    ? askHost(deps.host, { ...target, method }, String(token))
    : Promise.resolve(null));
  const secret = token ?? privateKey;
  const input = await accountInput(keyTools(deps.host), {
    ...target,
    label: body.label,
    method,
    ...(secret === undefined ? { generate: true } : { secret }),
  });

  return { input, identity };
};

/**
 * Checks a new token of a person's account with its host before it replaces
 * the old one.
 *
 * @param {PersonalDeps} deps - The host
 * @param {GitAccountRecord} account - The account
 * @param {string} token - The new token
 * @returns {Promise<Identity | null>} Whose it is, if the host can be asked
 */
export const prepareRenewal = async (deps, account, token) => {
  if (account.method !== 'token') {
    throw conflict(
      account.method === 'cli'
        ? `${account.label} is signed in with a code: sign in again`
        : `${account.label} uses an SSH key: remove it and connect it again`
    );
  }

  if (!canAsk(account)) {
    return null;
  }

  const identity = await askHost(deps.host, account, token);
  assertSameUser(account, identity);

  return identity;
};

/**
 * Asks the host of a person's account whether it still works, and which
 * addresses are theirs now.
 *
 * @param {PersonalDeps} deps - The accounts and the host
 * @param {string} personId - The person
 * @param {string} id - The account
 * @returns {Promise<GitCheck>} The stored result
 */
export const testOwnAccount = async (deps, personId, id) => {
  const services = servicesOf(deps.services, personId);
  const account = await services.git.getAccount(id, { idOnly: true });
  const now = deps.host.now();

  if (!canAsk(account)) {
    return services.git.recordAccountCheck(id, {
      check: {
        status: 'info',
        at: now,
        detail: `${account.host} cannot be asked about this account`,
      },
      tested: account,
    });
  }

  /** @type {Partial<Identity> & { check: GitCheck }} */
  let found;

  try {
    const { token, apiHost } = await httpsToken(
      { services, host: deps.host },
      account
    );
    found = await askHost(apiHost, account, token);
  } catch (error) {
    found = { check: failedCheck(account, error, now) };
  }

  if (account.method === 'cli') {
    // Its login renews itself, and knows its own time.
    delete found.expiresAt;
    const problem = await cliHealth(services, account, now);

    if (problem && found.check.status === 'ok') {
      found.check = { ...found.check, status: 'warn', detail: problem };
    }
  }

  return services.git.recordAccountCheck(id, { ...found, tested: account });
};
