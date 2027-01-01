/**
 * A restore asked for on the dashboard. The daemon verifies the backup, notes
 * which one in a file of its own, and applies it as it starts again, before it
 * opens the database.
 */
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS, RESTORE_PENDING_FILE } from '#core/constants.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { formatKey, keyFor } from '#store/backup-key.mjs';
import { findBackup } from '#store/backup-library.mjs';
import { keyId, openSealedFile } from '#store/backup-seal.mjs';

import { liveNodes, otherMembers, runningJobs } from './store-move.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { PendingRestore, RestoreBy } from './backup-types.d.ts' */
/** @import { CredentialOffer } from './restore-types.d.ts' */

/** How long it waits for the daemon to start again. */
export const RESTORE_WAIT_MS = 5 * MINUTE_MS;

/**
 * Refuses a restore under running jobs, or beside other nodes of a cluster.
 *
 * @param {Store} store - The database in use
 * @param {string} nodeId - This node
 * @returns {Promise<void>}
 */
const assertIdle = async (store, nodeId) => {
  const running = await runningJobs(store);

  if (running > 0) {
    throw conflict(
      `${running} job(s) are running: let them end or cancel them first`
    );
  }

  const others = await otherMembers(store, nodeId);

  if (store.driver === 'postgres') {
    const live = await liveNodes(store, nodeId);
    others.push(...live.filter(name => !others.includes(name)));
  }

  if (others.length > 0) {
    throw conflict(
      `other nodes use this database (${others.join(', ')}): stop them and restore on the server with vespiary restore`
    );
  }
};

/**
 * Verifies a backup whole, and leaves it to be restored at the next start.
 *
 * @param {{ store: Store, paths: Paths, nodeId: string }} deps - The database
 * in use, the paths and this node
 * @param {{ id: string, key?: string, by: RestoreBy, keep?: CredentialOffer[],
 * expected?: string }} request - Which backup, the key where it was made with
 * another one, who asks, the credentials they accepted, and what the file must
 * be for that
 * @returns {Promise<{ id: string, sha256: string, madeAt: number,
 * expiresAt: number }>} What waits
 */
export const requestRestore = async (
  { store, paths, nodeId },
  { id, key, by, keep, expected }
) => {
  await assertIdle(store, nodeId);
  const { path, entry } = await findBackup(paths.home, id);
  const used = await keyFor(paths.home, key);

  if (!used || keyId(used) !== entry.keyId) {
    throw invalid(
      `this backup was made with another key (id ${entry.keyId}): send that key`
    );
  }

  const { sha256 } = await openSealedFile(path, { key: used });

  if (expected && sha256 !== expected) {
    throw conflict('this is not the file that was uploaded: upload it again');
  }

  const expiresAt = Date.now() + RESTORE_WAIT_MS;
  /** @type {PendingRestore} */
  const pending = {
    id,
    sha256,
    ...(key && { key: formatKey(used) }),
    by,
    ...(keep && { keep }),
    expiresAt,
  };
  await writeFileAtomic(
    join(paths.home, RESTORE_PENDING_FILE),
    JSON.stringify(pending),
    { mode: 0o600 }
  );

  return { id, sha256, madeAt: entry.at, expiresAt };
};
