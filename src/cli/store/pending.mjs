/**
 * Applies a restore that was asked for on the dashboard, as the daemon starts
 * and before it opens the database. It is used up first, so that nothing
 * applies it twice, and one that fails leaves the database as it was.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { RESTORE_PENDING_FILE } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { readFileOrNull } from '#core/fs.mjs';
import { cutText } from '#core/text.mjs';
import { removeLeftovers } from '#services/backup.mjs';
import {
  BACKUP_DIR_PREFIX,
  OFFER_DIR_PREFIX,
  UPLOAD_DIR_PREFIX,
} from '#services/constants.mjs';
import { parseKey } from '#store/backup-key.mjs';
import { findBackup } from '#store/backup-library.mjs';

import { WORK_DIR } from './files.mjs';
import { lockOffline } from './offline.mjs';
import { restoreStore } from './restore.mjs';

/** @import { PendingRestore, RestoreOutcome, RestoreReport } from '#services/backup-types.d.ts' */
/** @import { CredentialOffer } from '#services/restore-types.d.ts' */
/** @import { OfflineNode, RestoreResult } from './types.d.ts' */

/** How many names a report lists, and how long each may be. */
const LISTED = 200;
const LINE_CHARS = 500;

/**
 * @param {string[]} lines - Names or settings
 * @returns {string[]} As many of them as a report holds
 */
const listed = lines =>
  lines.slice(0, LISTED).map(line => cutText(String(line), LINE_CHARS));

/**
 * What the dashboard tells an owner about their restore.
 *
 * @param {RestoreResult} result - What was done
 * @returns {RestoreReport} What came back without, or switched off
 */
const reportOf = ({
  running,
  settings,
  held,
  access,
  rights,
  credentials,
}) => ({
  withoutCredential: listed(running.bare),
  credentialsKept: listed(
    credentials.map(
      ({ what, name, to }) =>
        `${what} ${name}${to.length ? ` (${to.join(', ')})` : ''}`
    )
  ),
  credentialsNotBack: running.secrets ?? 0,
  projects: listed(running.projects),
  switchedOff: listed(running.left),
  mcpAndSkills: running.catalog,
  archivedMemories: running.memories,
  settings: listed(settings),
  removedPeople: listed(rights?.people ?? []),
  removedPasskeys: listed(rights?.passkeys ?? []),
  held,
  ended: access,
});

/**
 * @param {OfflineNode} node - The node
 * @param {PendingRestore} pending - What was asked for
 * @returns {Promise<RestoreResult>} What was done
 */
const apply = async (node, pending) => {
  if (!(Date.now() <= pending.expiresAt)) {
    throw conflict('it waited too long for Vespiary to start again');
  }

  // Without it the file would not be held to what was verified.
  if (!/^[0-9a-f]{64}$/.test(pending.sha256)) {
    throw conflict('it names no verified file');
  }

  const { path } = await findBackup(node.paths.home, pending.id);
  return restoreStore(node, {
    file: path,
    cwd: node.paths.home,
    sha256: pending.sha256,
    ...(pending.key && { key: parseKey(pending.key) }),
    dashboard: pending.by,
    keepCredentials: Boolean(pending.keep),
    /**
     * What the owner saw and accepted, when they asked.
     *
     * @returns {Promise<CredentialOffer[]>} It
     */
    askCredentials: async () => pending.keep ?? [],
    /**
     * A database that somebody asked on the dashboard about holds people.
     *
     * @returns {Promise<never>} Never
     */
    askSettings: async () => {
      throw conflict('the database in use holds nothing to keep');
    },
    /**
     * Nobody saw what new projects would run, so it stays off.
     *
     * @returns {Promise<boolean>} No
     */
    askRunning: async () => false,
  });
};

/**
 * Applies and uses up what waits.
 *
 * @param {OfflineNode} node - The node, held alone
 * @returns {Promise<RestoreOutcome | null>} How it ended, or null when nothing
 * waited
 */
const applyHeld = async node => {
  const file = join(node.paths.home, RESTORE_PENDING_FILE);
  const text = await readFileOrNull(file);

  if (text === null) {
    return null;
  }

  /** @type {RestoreOutcome} */
  const outcome = {
    at: Date.now(),
    ok: false,
    id: null,
    sha256: null,
    by: null,
    error: null,
    report: null,
  };

  try {
    // Gone before anything of it is applied.
    await rm(file);
    const pending = /** @type {PendingRestore} */ (JSON.parse(text));
    Object.assign(outcome, {
      id: pending.id,
      sha256: pending.sha256,
      by: pending.by,
    });
    const result = await apply(node, pending);
    outcome.ok = true;
    outcome.report = reportOf(result);
  } catch (error) {
    outcome.error = cutText(
      /** @type {Error} */ (error).message ?? String(error),
      500
    );
  }

  return outcome;
};

/**
 * Restores what waits, if anything does.
 *
 * @param {Omit<OfflineNode, typeof Symbol.dispose>} node - The node, before
 * its database is open
 * @returns {Promise<RestoreOutcome | null>} How it ended, or null when nothing
 * waited
 */
export const applyPendingRestore = async node => {
  let unlock;

  try {
    unlock = lockOffline(node.paths.home);
  } catch {
    // A move or restore by hand is under way: its copies are not leftovers.
    return null;
  }

  using held = { ...node, [Symbol.dispose]: unlock };
  // Plain copies of a daemon that stopped half way.
  await removeLeftovers(held.paths.run, [
    BACKUP_DIR_PREFIX,
    UPLOAD_DIR_PREFIX,
    OFFER_DIR_PREFIX,
    WORK_DIR,
  ]);
  const outcome = await applyHeld(held);

  return outcome;
};
