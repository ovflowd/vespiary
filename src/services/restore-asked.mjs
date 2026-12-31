/**
 * What the dashboard asks of a restore. Where this installation is empty, the
 * session that uploaded a backup may keep its credentials: it is shown them,
 * and names the list it saw as it asks for the restore.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { freshDatabase, openBackup } from '#cli/store/backup-file.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { keyFor } from '#store/backup-key.mjs';
import { findBackup } from '#store/backup-library.mjs';
import { keyId } from '#store/backup-seal.mjs';

import { OFFER_DIR_PREFIX } from './constants.mjs';
import { readCurrent } from './restore-access.mjs';
import {
  isEmptyInstallation,
  listCredentials,
  listDigest,
  readOffered,
} from './restore-offer.mjs';
import { requestRestore } from './restore-request.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/**
 * @import {
 *   BackupService,
 *   CredentialsOffered,
 *   RestoreBy,
 * } from './backup-types.d.ts'
 */

/**
 * @typedef {object} Deps
 * @property {Store} store - The database in use
 * @property {Paths} paths - The home's paths
 * @property {string} nodeId - This node
 * @property {<T>(work: () => Promise<T>) => Promise<T>} reading - Runs one
 * reading of a backup at a time
 * @property {(bytes: number, what: string) => Promise<void>} assertSpace -
 * Refuses what the disk has no room for
 */

/** What a session of the dashboard uploaded, and what it was. */
/** @typedef {Map<string, { sessionKey: string, sha256: string }>} Uploads */

/**
 * Reads which credentials a backup holds, where the installation is empty and
 * the one who asks is the session that uploaded it.
 *
 * @param {Deps & { uploads: Uploads }} deps - The database, and who uploaded
 * what
 * @param {{ id: string, key?: string, by: RestoreBy, sessionKey?: string }}
 * request - Which backup, its key and who asks
 * @returns {Promise<CredentialsOffered | null>} The list, or null where
 * nothing is asked
 */
const offer = async (deps, { id, key, by, sessionKey }) => {
  const { store, paths, uploads, assertSpace } = deps;
  const upload = uploads.get(id);

  if (!upload || upload.sessionKey !== sessionKey) {
    return null;
  }

  const current = await readCurrent(store);

  if (!isEmptyInstallation(current, by.personId)) {
    return null;
  }

  const { path, entry } = await findBackup(paths.home, id);
  const used = await keyFor(paths.home, key);

  if (!used || keyId(used) !== entry.keyId) {
    throw invalid(
      `this backup was made with another key (id ${entry.keyId}): send that key`
    );
  }

  // Its plain copy, and that one brought up to this version.
  await assertSpace(2 * entry.size, 'to read this backup');
  const folder = await mkdtemp(join(paths.run, OFFER_DIR_PREFIX));

  try {
    const fresh = await freshDatabase();
    await using opened = new AsyncDisposableStack();
    const source = await openBackup(path, {
      folder,
      fresh,
      key: used,
      sha256: upload.sha256,
    });
    opened.defer(() => source.close());
    const offered = await readOffered(source);
    const credentials = listCredentials(offered, current);
    // The one who asks stays the owner, so nobody else gets a right back.
    const people = offered.people
      .filter(person => person.id !== by.personId)
      .map(person => String(person.name))
      .toSorted();

    return credentials.length === 0
      ? null
      : {
          sha256: upload.sha256,
          list: listDigest(credentials),
          credentials,
          people,
        };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

/**
 * @param {Deps} deps - The database, the paths and this node
 * @returns {Pick<BackupService, 'offerCredentials' | 'requestRestore'> &
 * { uploaded: (made: { id: string, sha256: string }, sessionKey?: string) =>
 * void }} What the dashboard's restore goes through
 */
export const createRestoreRequests = deps => {
  const { store, paths, nodeId, reading, assertSpace } = deps;
  const uploads = /** @type {Uploads} */ (new Map());
  /** @type {BackupService['offerCredentials']} */
  const offerCredentials = request =>
    reading(() => offer({ ...deps, uploads }, request));

  return {
    offerCredentials,
    /**
     * Remembers which session of the dashboard sent a file.
     *
     * @param {{ id: string, sha256: string }} made - The upload
     * @param {string} [sessionKey] - The session
     * @returns {void}
     */
    uploaded({ id, sha256 }, sessionKey) {
      if (sessionKey) {
        uploads.set(id, { sessionKey, sha256 });
      }
    },
    /**
     * @param {Parameters<BackupService['requestRestore']>[0]} asked - Which
     * backup, who asks and which list of credentials they accepted
     * @returns {ReturnType<typeof requestRestore>} What waits for the restart
     */
    async requestRestore({ sessionKey, keepCredentials, ...request }) {
      const { entry } = await findBackup(paths.home, request.id);
      // Its plain copy, the new database and the one kept of today's.
      await assertSpace(3 * entry.size, 'to restore this backup');

      if (!keepCredentials) {
        return requestRestore({ store, paths, nodeId }, request);
      }

      const found = await offerCredentials({ ...request, sessionKey });

      if (!found) {
        throw conflict(
          'the credentials of this backup cannot be kept: that is only for the session that uploaded it, on an installation with no job, no stored credential and nobody else'
        );
      }

      if (found.list !== keepCredentials) {
        throw conflict(
          'the list of credentials is another one now: look at it again'
        );
      }

      return requestRestore(
        { store, paths, nodeId },
        { ...request, keep: found.credentials, expected: found.sha256 }
      );
    },
  };
};
