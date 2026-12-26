import { hasErrorCode, invalid } from '#core/errors.mjs';

import { packIndex, unpackIndex } from './bundle.mjs';
import { inspectIndex, refresh, validateHub } from './hub-index.mjs';

/** @import {Catalog, HubPublication} from './index.mjs' */
/** @import {Action, Hub} from './hub-index.mjs' */

/** @param {Pick<Hub,'url'|'ref'>} a - Existing location
 * @param {Pick<Hub,'url'|'ref'>} b - New location
 * @returns {boolean} Whether both point at the same URL and ref. */
const sameLocation = (a, b) => a.url === b.url && a.ref === b.ref;

/** Legacy caches lack import metadata. Only an offline cache proves an import.
 * @param {HubPublication|undefined} existing - Cached publication
 * @returns {HubPublication['snapshot']} The imported index to keep, if there is
 * one. */
function retainedSnapshot(existing) {
  if (!existing || existing.snapshot === null) {
    return;
  }
  const index = existing.snapshot?.index ?? existing.index;
  if (index) {
    const { url, ref } = existing.source;
    const origin = existing.snapshot ?? {
      url,
      ref,
      imported: url === 'offline',
    };
    return { ...origin, index };
  }
}

/** Keep the cached publication when it still passes the hub's trust settings.
 * @param {HubPublication|undefined} existing - Cached publication
 * @param {Hub} source - New hub settings
 * @returns {HubPublication} Updated hub and any retained import */
export function updateHub(existing, source) {
  validateHub(source);
  const snapshot = retainedSnapshot(existing);
  let index =
    existing && sameLocation(existing.source, source)
      ? existing.index
      : undefined;
  if (
    snapshot &&
    (sameLocation(snapshot, source) ||
      (snapshot.imported && source.url === 'offline'))
  ) {
    index = snapshot.index;
  }
  if (index) {
    try {
      const active = inspectIndex(source, index);
      return {
        ...active,
        snapshot: snapshot ? { ...snapshot, index: undefined } : null,
      };
    } catch (error) {
      if (!hasErrorCode(error, 'E_INVALID')) {
        throw error;
      }
    }
  }
  return {
    source,
    items: [],
    snapshot: snapshot ?? null,
  };
}

/** @param {Catalog} next - Atomic catalog
 * @param {Extract<Action,{action:'import'|'refresh'|'export'}>} input - Mirror action
 * @returns {Promise<{ bundle: string } | undefined>} The bundle for an export;
 * other actions update the catalog in place. */
export async function mirror(next, input) {
  const entry = next.hubs[input.name];
  if (!entry) {
    throw invalid('Unknown hub');
  }
  if (input.action === 'export') {
    if (!entry.index) {
      throw invalid('Refresh before exporting');
    }
    inspectIndex(entry.source, entry.index);
    return { bundle: packIndex(entry.index) };
  }
  let index;
  if (input.action === 'import') {
    index = unpackIndex(input.bundle);
  } else {
    index = await refresh(entry.source);
  }
  const publication = inspectIndex(entry.source, index);
  const { url, ref } = entry.source;
  next.hubs[input.name] = {
    ...publication,
    snapshot: input.action === 'import' ? { url, ref, imported: true } : null,
  };
}
