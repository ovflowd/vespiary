import { z } from 'zod';

import { conflict, invalid, isVespiaryError } from '#core/errors.mjs';
import {
  accountSecret,
  httpsToken,
  parseOauthSecret,
} from '#git/credentials.mjs';
import { apiBase } from '#git/hosts.mjs';

import { adapters, presets, targetOf } from './adapters.mjs';
import {
  authKind,
  hostKind,
  requestedPermissions,
  selection,
  unionSelection,
} from './catalogue.mjs';
import { inspectApp } from './github-app.mjs';
import { inspect } from './inspection.mjs';

/** @import { GitAccountRecord, HostDeps } from '#git/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { AuthKind, Connection, HostTarget, Inspection, Selection } from './types.d.ts' */

/** @typedef {{ services: Pick<Services, 'git'|'secrets'|'audit'>, host: HostDeps }} ConnectionDeps */

export const baseUrl = z.string().trim().min(1).max(2048);
export const hostInput = z.strictObject({ kind: hostKind, baseUrl });
export const choice = z.strictObject({ baseUrl, auth: authKind, selection });

/**
 * Generate a native token settings link with the fields the host supports.
 * @param {HostTarget} target - Host and base URL
 * @param {AuthKind} auth - Credential type
 * @param {Selection} selected - Requested access
 * @returns {{permissions:string[],scope:string,patUrl:string|null}} Sign-in instructions
 */
export const plan = (target, auth, selected) => {
  const { baseUrl: base } = targetOf(target);
  const permissions = requestedPermissions(target.kind, auth, selected);
  const params = new URLSearchParams();
  let path;
  switch (auth) {
    case 'classic':
      path = '/settings/tokens/new';
      params.set('description', 'Vespiary');
      params.set('scopes', permissions.join(','));
      break;
    case 'fine-grained':
      path = '/settings/personal-access-tokens/new';
      params.set('name', 'Vespiary');
      for (const expression of permissions) {
        const [name, level] = expression.split('=');
        params.set(name, level);
      }
      break;
    case 'pat':
      path =
        target.kind === 'gitlab'
          ? '/-/user_settings/personal_access_tokens'
          : '/user/settings/applications';
      if (target.kind === 'gitlab') {
        params.set('name', 'Vespiary');
        if (permissions.length) {
          params.set('scopes', permissions.join(','));
        }
      }
      break;
    default:
      break;
  }
  return {
    permissions,
    scope: permissions.join(' '),
    patUrl: path ? `${base}${path}${params.size ? `?${params}` : ''}` : null,
  };
};

/**
 * Resolve the installation persisted for an API account.
 * @param {GitAccountRecord} account - Stored account
 * @returns {HostTarget} Host target
 */
export const connectionTarget = account => {
  if (!account.connection || account.hostType === 'generic') {
    throw invalid('This account has no git host permission settings');
  }
  return { kind: account.hostType, baseUrl: account.connection.baseUrl };
};

/**
 * Inspect a stored or candidate credential with the managed network policy.
 * @param {ConnectionDeps} deps - Host and clock
 * @param {HostTarget} target - Host
 * @param {{auth:AuthKind,selected:Selection,token:string,expiresAt?:number|null}} candidate - Credential and access
 * @returns {Promise<Connection>} Inspected grant set
 */
export const inspectConnection = async (
  { host },
  target,
  { auth, selected, token, expiresAt = null }
) => {
  plan(target, auth, selected);
  const inspection = await inspect(host.fetch, target, {
    auth,
    token,
    selection: selected,
    now: host.now(),
  });
  inspection.expiresAt ??= expiresAt;
  const needs = /** @type {Selection} */ (
    Object.fromEntries(
      inspection.grants
        .filter(grant => grant.status === 'missing')
        .map(grant => [grant.capability, grant.access])
    )
  );
  return {
    baseUrl: targetOf(target).baseUrl,
    auth,
    selection: selected,
    inspection,
    needs,
    requestedAt: Object.keys(needs).length ? host.now() : null,
  };
};

/**
 * An existing credential remains active until the replacement verifies.
 * @param {Connection} candidate - New report
 * @param {Inspection} [previous] - Prior identity
 * @param {boolean} [confirmWrites] - Administrator confirmed fine-grained write permissions
 * @returns {void}
 */
export const validateReplacement = (
  candidate,
  previous,
  confirmWrites = false
) => {
  if (candidate.inspection.login !== previous?.login && previous) {
    throw invalid('The replacement signs in as a different account');
  }
  if (
    candidate.inspection.expiresAt !== null &&
    candidate.inspection.expiresAt <= candidate.inspection.verifiedAt
  ) {
    throw invalid('The credential is expired');
  }
  if (
    previous &&
    candidate.inspection.grants.some(
      grant =>
        grant.status !== 'granted' &&
        !(
          confirmWrites &&
          candidate.auth === 'fine-grained' &&
          grant.access === 'write' &&
          grant.status === 'unverified' &&
          grant.readVerified
        )
    )
  ) {
    throw invalid(
      'The replacement credential could not verify every requested permission'
    );
  }
};

/**
 * Recover the installation URL for a supported existing account.
 * @param {GitAccountRecord} account - Stored account
 * @returns {HostTarget} Canonical installation target
 */
const legacyTarget = account => {
  const { hostType: kind, host } = account;
  if (
    kind === 'generic' ||
    !['token', 'oauth', 'github-app'].includes(account.method)
  ) {
    throw invalid('Use Test for this sign-in method');
  }
  const base = apiBase(account);
  const suffix = adapters[kind].apiPath;
  const installationUrl = base?.endsWith(suffix)
    ? base.slice(0, -suffix.length)
    : presets[kind];
  const target = { kind, baseUrl: installationUrl };
  if (targetOf(target).apiUrl !== base || targetOf(target).host !== host) {
    throw invalid(
      'This account has a custom API origin. Add a connection with the installation’s HTTPS base URL'
    );
  }
  return target;
};

/**
 * Determine a compatible auth type for accounts created before permission settings.
 * @param {GitAccountRecord} account - Stored account
 * @param {string} token - Credential
 * @returns {AuthKind} Credential catalogue
 */
const legacyAuth = (account, token) => {
  if (account.method === 'github-app') {
    return 'app';
  }
  if (account.method === 'oauth') {
    return account.hostType === 'gitea' ? 'oauth' : 'device';
  }
  if (account.hostType === 'github') {
    return token.startsWith('github_pat_') ? 'fine-grained' : 'classic';
  }
  return 'pat';
};

/**
 * Tenant account verification uses its published application grant model.
 * @param {ConnectionDeps} deps - Host and clock
 * @param {GitAccountRecord} account - App account
 * @param {HostTarget} target - Host
 * @param {{auth:AuthKind,selected:Selection,token:string,expiresAt?:number|null}} candidate - Credential and desired access
 * @returns {Promise<Connection>} Current state
 */
const inspectStored = (deps, account, target, candidate) => {
  if (candidate.auth === 'app' && account.appId) {
    return inspectApp(deps.host, target, {
      appId: account.appId,
      privateKey: candidate.token,
      selected: candidate.selected,
    });
  }
  return inspectConnection(deps, target, candidate);
};

/**
 * An inconclusive probe does not clear an outstanding permission request.
 * @param {Connection} state - Fresh report
 * @param {Connection|undefined} previous - Stored report
 * @param {number} now - Clock
 */
const keepPendingRequests = (state, previous, now) => {
  for (const [group, access] of Object.entries(previous?.needs ?? {})) {
    if (
      !state.inspection.grants.some(
        grant => grant.capability === group && grant.status === 'granted'
      )
    ) {
      state.needs[/** @type {keyof Selection} */ (group)] =
        /** @type {'read'|'write'} */ (access);
    }
  }
  state.selection = previous?.selection ?? state.selection;
  state.requestedAt = Object.keys(state.needs).length
    ? (previous?.requestedAt ?? state.requestedAt ?? now)
    : null;
};

/**
 * Turn an explicitly rejected current credential into an actionable report.
 * @param {Connection} previous - Last successful report
 * @param {number} now - Clock
 * @returns {Connection} Re-authorization state
 */
const rejectedConnection = (previous, now) => {
  const needs = unionSelection(
    { profile: 'read' },
    unionSelection(previous.selection, previous.needs)
  );
  return {
    ...previous,
    needs,
    requestedAt: previous.requestedAt ?? now,
    inspection: {
      ...previous.inspection,
      verifiedAt: now,
      scopes: null,
      organizations: null,
      repositories: null,
      grants: previous.inspection.grants.map(grant => ({
        ...grant,
        status: 'missing',
      })),
    },
  };
};

/**
 * Preserve tool eligibility when first recording a legacy account's grants.
 * @param {Connection} state - New report
 * @param {Connection|null|undefined} previous - Stored report
 */
const preserveLegacyTools = (state, previous) => {
  state.legacyTools = previous ? previous.legacyTools : true;
};

/**
 * Renew a sign-in before it is inspected. One that cannot renew keeps its old
 * token: the host rejects it, and the account asks to be re-authorized.
 * @param {ConnectionDeps} deps - Services and host
 * @param {GitAccountRecord} account - Account snapshot
 * @returns {Promise<GitAccountRecord>} The account as it is now
 */
const renewed = async (deps, account) => {
  if (account.method !== 'oauth') {
    return account;
  }
  await httpsToken(deps, account).catch(() => null);
  return deps.services.git.getAccount(account.id, { idOnly: true });
};

/**
 * Persist a fresh report only if its credential is still current.
 * @param {ConnectionDeps} deps - Services and host
 * @param {GitAccountRecord} snapshot - Account snapshot
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const verifyConnection = async (deps, snapshot) => {
  const account = await renewed(deps, snapshot);
  const previous = account.connection;
  const target = previous ? connectionTarget(account) : legacyTarget(account);
  const secret = await accountSecret(deps.services, account);
  const token =
    account.method === 'oauth' ? parseOauthSecret(secret).accessToken : secret;
  const auth = previous?.auth ?? legacyAuth(account, token);
  const level =
    ['classic', 'device', 'app'].includes(auth) && target.kind === 'github'
      ? 'write'
      : 'read';
  const selected = previous
    ? unionSelection(previous.selection, previous.needs)
    : { code: level, profile: 'read' };
  let state;
  try {
    state = await inspectStored(deps, account, target, {
      auth,
      selected: /** @type {Selection} */ (selected),
      token,
      expiresAt: account.expiresAt,
    });
    keepPendingRequests(state, previous, deps.host.now());
    preserveLegacyTools(state, previous);
  } catch (error) {
    if (
      !previous ||
      !isVespiaryError(error) ||
      !(
        /** @type {{credentialRejected?:boolean}|undefined} */ (error.details)
          ?.credentialRejected
      )
    ) {
      throw error;
    }
    state = rejectedConnection(previous, deps.host.now());
  }
  const saved = await deps.services.git.updateAccount(
    account.id,
    { expiresAt: state.inspection.expiresAt },
    { state, revision: account.connectionRevision ?? 0 }
  );
  return saved;
};

/**
 * Update the administrator's CI write selection for the current App.
 * The cancellation worker verifies the grant with a repository-scoped mint.
 * @param {ConnectionDeps} deps - Services
 * @param {GitAccountRecord} account - Account snapshot
 * @param {boolean} [enabled] - Whether to allow cancellation
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const enableAppCiWrite = async (
  { services },
  account,
  enabled = true
) => {
  const { connection } = account;
  if (
    account.hostType !== 'github' ||
    account.method !== 'github-app' ||
    !account.appId ||
    connection?.auth !== 'app'
  ) {
    throw invalid('Changing CI write requires a managed GitHub App connection');
  }
  if ((connection.selection.ci === 'write') === enabled) {
    return account;
  }
  const needs = { ...connection.needs };
  if (!enabled && needs.ci === 'write') {
    delete needs.ci;
  }
  return services.git.updateAccount(
    account.id,
    {},
    {
      state: {
        ...connection,
        selection: { ...connection.selection, ci: enabled ? 'write' : 'read' },
        needs,
        requestedAt: Object.keys(needs).length ? connection.requestedAt : null,
      },
      revision: account.connectionRevision ?? 0,
    }
  );
};

/**
 * Replace a personal access token or GitHub App key after checking the new grants.
 * @param {ConnectionDeps} deps - Services and host
 * @param {GitAccountRecord} account - Account snapshot
 * @param {Selection} selected - Requested scope set
 * @param {string|{token:string,confirmWrites?:boolean}} credential - Replacement secret and optional write confirmation
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const replacePat = async (deps, account, selected, credential) => {
  const { token, confirmWrites } =
    typeof credential === 'string' ? { token: credential } : credential;
  const target = connectionTarget(account);
  const previous = account.connection;
  if (!['token', 'github-app'].includes(account.method) || !previous) {
    throw conflict('Use device sign-in to update this connection');
  }
  const effective = unionSelection(
    unionSelection(previous.selection, previous.needs),
    selected
  );
  plan(target, previous.auth, effective);
  const state = await inspectStored(deps, account, target, {
    auth: previous.auth,
    selected: effective,
    token,
  });
  validateReplacement(state, previous.inspection, confirmWrites);
  state.legacyTools = previous.legacyTools;
  const saved = await deps.services.git.updateAccount(
    account.id,
    { secret: token, expiresAt: state.inspection.expiresAt },
    { state, revision: account.connectionRevision ?? 0 }
  );
  return saved;
};
