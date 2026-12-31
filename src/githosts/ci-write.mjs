import { invalid } from '#core/errors.mjs';

import { authMethods } from './catalogue.mjs';

/** @import { GitAccountRecord } from '#git/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Connection } from './types.d.ts' */

/** Restore the previous CI selection and clear any pending request for write.
 * @param {Connection} connection - Current report
 * @returns {Connection} Report with cancellation disabled */
function withoutCiWrite({ ciBeforeWrite, ...connection }) {
  const selection = { ...connection.selection };
  const needs = { ...connection.needs };
  if (selection.ci === 'write') {
    if (ciBeforeWrite === null) {
      delete selection.ci;
    } else {
      selection.ci = 'read';
    }
  }
  if (needs.ci === 'write') {
    delete needs.ci;
  }
  return {
    ...connection,
    selection,
    needs,
    requestedAt: Object.keys(needs).length ? connection.requestedAt : null,
  };
}

/**
 * Update the administrator's cancellation opt-in for a managed GitHub account.
 * Enabling it in place is App-only and the worker verifies the installation grant.
 * @param {{services: Pick<Services, 'git'>}} deps - Services
 * @param {GitAccountRecord} account - Account snapshot
 * @param {boolean} enabled - Whether to allow cancellation
 * @returns {Promise<GitAccountRecord>} Updated account
 */
export const setCiWrite = async ({ services }, account, enabled) => {
  const { connection } = account;
  if (
    account.hostType !== 'github' ||
    !connection ||
    !(
      /** @type {readonly string[]} */ (authMethods.github).includes(
        connection.auth
      )
    ) ||
    account.method === 'ssh'
  ) {
    throw invalid('Changing CI write requires a managed GitHub connection');
  }
  const app =
    account.method === 'github-app' &&
    account.appId &&
    connection.auth === 'app';
  if (enabled && !app) {
    throw invalid(
      'Enabling CI write in place requires a managed GitHub App connection'
    );
  }
  const writing = connection.selection.ci === 'write';
  if (enabled ? writing : !writing && connection.needs.ci !== 'write') {
    return account;
  }
  /** @type {Connection} */
  const state = enabled
    ? {
        ...connection,
        ciBeforeWrite: connection.selection.ci === 'read' ? 'read' : null,
        selection: { ...connection.selection, ci: 'write' },
      }
    : withoutCiWrite(connection);
  return services.git.updateAccount(
    account.id,
    {},
    {
      state,
      revision: account.connectionRevision ?? 0,
    }
  );
};
