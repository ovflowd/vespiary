import { conflict, hasErrorCode, invalid } from '#core/errors.mjs';

import { permissions, unionSelection } from './catalogue.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Capability, Level } from './types.d.ts' */

/**
 * Raise the same re-authorization state for operation errors and MCP requests.
 * @param {Services['git']} git - Git account store
 * @param {string} id - Git account ID
 * @param {{group:Capability,access:Level,now:number,revision?:number}} requested - Capability and failing credential revision
 * @returns {Promise<boolean>} Whether this is a managed connection
 */
export const requestPermission = async (
  git,
  id,
  { group, access, now, revision }
) => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const account = await git.getAccount(id, { idOnly: true });
    const { connection, hostType } = account;
    const currentRevision = account.connectionRevision ?? 0;
    if (
      !connection ||
      hostType === 'generic' ||
      (revision !== undefined && currentRevision !== revision)
    ) {
      return false;
    }
    if (!permissions(hostType, connection.auth, group, access).length) {
      throw invalid('This host does not support the requested access');
    }
    const needs = unionSelection(connection.needs, {
      [group]: connection.selection[group] === 'write' ? 'write' : access,
    });
    if (needs[group] === connection.needs[group]) {
      return true;
    }
    try {
      await git.updateAccount(
        id,
        {},
        {
          revision: currentRevision,
          state: {
            ...connection,
            needs,
            requestedAt: connection.requestedAt ?? now,
          },
        }
      );
      return true;
    } catch (error) {
      if (!hasErrorCode(error, 'E_CONFLICT')) {
        throw error;
      }
    }
  }
  throw conflict('Git host connection changed. Refresh and retry');
};
