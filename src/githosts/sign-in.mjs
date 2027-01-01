import { invalid } from '#core/errors.mjs';

import { targetOf } from './adapters.mjs';
import {
  hostKind,
  unionSelection,
  validateDeviceScopes,
} from './catalogue.mjs';
import { inspectConnection, plan, validateReplacement } from './connection.mjs';
import { inspectApp } from './github-app.mjs';

/** @import { accountBody, deviceBody } from '#git/inputs.mjs' */
/** @import { DeviceStart } from '#git/device.mjs' */
/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { ConnectionDeps } from './connection.mjs' */
/** @import { z } from 'zod' */

/**
 * Asks the host about a credential.
 * @param {ConnectionDeps} deps - Host and services
 * @param {z.output<typeof accountBody>} body - API request
 * @returns {Promise<[any, any]>} The account to store and its grant
 */
const verifyAccount = async (deps, body) => {
  const { permissions, secret, label, isDefault, appId, method } = body;
  const kind = hostKind.safeParse(body.hostType);
  if (
    !kind.success ||
    !permissions ||
    !secret ||
    !['classic', 'fine-grained', 'pat', 'app'].includes(permissions.auth)
  ) {
    throw invalid('Select a git host and provide a personal access token');
  }
  const target = { kind: kind.data, baseUrl: permissions.baseUrl };
  const { host, apiUrl } = targetOf(target);
  plan(target, permissions.auth, permissions.selection);
  if (permissions.auth === 'app') {
    if (method !== 'github-app' || !appId) {
      throw invalid('A GitHub App connection needs its app ID and private key');
    }
    const state = await inspectApp(deps.host, target, {
      appId,
      privateKey: secret,
      selected: permissions.selection,
    });
    return [
      {
        label,
        host,
        hostType: kind.data,
        apiUrl,
        method,
        appId,
        secret,
        isDefault,
      },
      state,
    ];
  }
  if (method !== 'token') {
    throw invalid('A PAT connection needs a personal access token');
  }
  const state = await inspectConnection(deps, target, {
    auth: permissions.auth,
    selected: permissions.selection,
    token: secret,
  });
  validateReplacement(state);
  return [
    {
      label,
      host,
      hostType: kind.data,
      apiUrl,
      method: 'token',
      secret,
      isDefault,
      expiresAt: state.inspection.expiresAt,
    },
    state,
  ];
};

/**
 * Verify a credential before storing it in the git account service.
 * @template [T=GitAccountRecord]
 * @param {ConnectionDeps} deps - Host and services
 * @param {z.output<typeof accountBody>} body - API request
 * @param {(input:any,state:any)=>Promise<T>} [store] - Writes the verified account
 * @returns {Promise<T>} What `store` returned
 */
export const createManagedAccount = async (
  deps,
  body,
  store = /** @type {any} */ (deps.services.git.createAccount)
) => {
  const [input, state] = await verifyAccount(deps, body);

  return store(input, state);
};

/**
 * Require a replacement to retain its configured host and identity.
 * @param {GitAccountRecord} current - Stored connection
 * @param {DeviceStart} input - Device flow fields
 * @param {string} baseUrl - Verified installation URL
 */
const validateDeviceTarget = (current, input, baseUrl) => {
  if (
    current.connection?.auth !== 'device' ||
    current.connection.baseUrl !== baseUrl ||
    current.hostType !== input.hostType ||
    current.label !== input.label
  ) {
    throw invalid(
      'Device re-authorization must use the existing account and host'
    );
  }
};

/**
 * Bind permissions and replacement to the same host and account.
 * @param {ConnectionDeps} deps - Account services
 * @param {z.output<typeof deviceBody> & {hostType:'github'|'gitlab'}} body - API request
 * @returns {Promise<DeviceStart>} Device flow inputs
 */
export const prepareDevice = async ({ services }, body) => {
  const { permissions, accountId, ...input } = body;
  if (!permissions && !accountId) {
    return input.scope
      ? { ...input, scope: validateDeviceScopes(input.hostType, input.scope) }
      : input;
  }
  if (
    !permissions ||
    permissions.auth !== 'device' ||
    input.method !== 'oauth'
  ) {
    throw invalid('Select device sign-in permissions for this host');
  }
  const current = await (accountId
    ? services.git.getAccount(accountId, { idOnly: true })
    : Promise.resolve(undefined));
  const target = { kind: input.hostType, baseUrl: permissions.baseUrl };
  const { host, apiUrl, baseUrl } = targetOf(target);
  if (current) {
    validateDeviceTarget(current, input, baseUrl);
  }
  const selected = current?.connection
    ? unionSelection(
        unionSelection(current.connection.selection, current.connection.needs),
        permissions.selection
      )
    : permissions.selection;
  return {
    ...input,
    host,
    apiUrl,
    scope: plan(target, 'device', selected).scope,
    clientId: input.clientId ?? current?.clientId,
    connection: { baseUrl, selection: selected },
    replacement: current,
  };
};
