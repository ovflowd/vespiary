import { hasErrorCode, invalid } from '#core/errors.mjs';
import { isFileProject } from '#services/projects.mjs';

import { HOST_KEY_ALERT } from './constants.mjs';
import { writeRunFiles } from './credentials.mjs';
import { checkPath, joinRemote } from './names.mjs';
import { pullSnapshot, readSnapshotState } from './snapshot.mjs';
import { scanHostKeys } from './ssh.mjs';
import { testRemote, transportOf } from './transports.mjs';

/** @import { Project } from '#services/types.d.ts' */
/**
 * @import {
 * FileRemote,
 * HostKey,
 * ProjectRemote,
 * RemoteCredentials,
 * RemoteEntry,
 * SnapshotState,
 * SourceGit,
 * SourceTools,
 * SourcesDeps,
 * WriteTarget,
 * } from './types.d.ts'
 */

/**
 * Raises an alert when an operation failed because a remote's host key no
 * longer matches its pin; other failures raise nothing here.
 *
 * @param {SourcesDeps} deps - The services
 * @param {FileRemote} remote - The remote
 * @param {unknown} error - What the operation threw
 * @returns {Promise<void>}
 */
export const alertOnHostKey = async (deps, remote, error) => {
  const details = /** @type {{ details?: { reason?: string } }} */ (error)
    .details;

  if (
    hasErrorCode(error, 'E_CONFLICT') &&
    details?.reason === 'host_key_changed'
  ) {
    await deps.services.eventsLog.append('alert', {
      subject: { kind: 'file-remote', id: remote.id },
      data: {
        level: 'error',
        kind: HOST_KEY_ALERT,
        remoteId: remote.id,
        text: `The SSH host key of ${remote.name} (${remote.host}) no longer matches its pin. Nothing was read or written. Re-pin it only once you know why it changed.`,
      },
    });
  }
};

/**
 * A file project's remote, with its root moved to the project's folder, and
 * the remote's credentials.
 *
 * @param {SourcesDeps} deps - The services
 * @param {Project} project - A file project
 * @returns {Promise<ProjectRemote>}
 * The remote and its credentials
 */
export const projectRemote = async (deps, project) => {
  if (!isFileProject(project) || !project.remoteId) {
    throw invalid(`project ${project.name} is not a file project`);
  }

  const remote = await deps.services.fileRemotes.get(project.remoteId);
  const credentials = await deps.services.fileRemotes.revealCredentials(
    remote.id
  );

  return {
    remote: { ...remote, root: projectRoot(remote, project) },
    credentials,
  };
};

/**
 * Where a file project's files live on its remote.
 *
 * @param {FileRemote} remote - The remote
 * @param {Project} project - The file project
 * @returns {string} The remote folder
 */
export const projectRoot = (remote, project) =>
  project.source === '.'
    ? remote.root
    : joinRemote(remote.root, project.source);

/**
 * The server and folder a write goes to, as its approval names them.
 *
 * @param {FileRemote} remote - The remote, its root already the project's
 * @returns {WriteTarget} The target
 */
export const writeTarget = remote => ({
  host: remote.host,
  port: remote.port ?? null,
  share: remote.share ?? null,
  root: remote.root,
});

/** Assemble the shared checkout and transport inputs after target resolution.
 * @param {SourcesDeps} deps - Daemon services
 * @param {Project} project - File project
 * @param {ProjectRemote} target - Project folder and credentials
 * @returns {{ home: string;
 * project: string;
 * repoDir: string;
 * remote: FileRemote;
 * credentials: RemoteCredentials;
 * tools: SourceTools;
 * git: SourceGit;
 * sync: { maxAgeMin?: number;
 * maxBytes?: number;
 * maxFiles?: number;
 * timeoutSec?: number;
 * exclude?: string[];
 * };
 * clock: { now(): number;
 * };
 * }} Inputs for a source operation scoped to this project and checkout.
 */
export const sourceOperation = (deps, project, { remote, credentials }) => ({
  home: deps.paths.home,
  project: project.id,
  repoDir: deps.paths.repo(project.name),
  remote,
  credentials,
  tools: deps.tools,
  git: deps.git,
  sync: project.sync,
  clock: deps.clock,
});

/**
 * Pulls a file project's snapshot, unless the last one is recent enough.
 *
 * @param {SourcesDeps} deps - Services, paths, tools, git and clock
 * @param {Project} project - A file project
 * @param {{ force?: boolean }} [options] - Pull even when fresh
 * @returns {Promise<SnapshotState>} The snapshot at the branch head
 */
export const refreshSnapshot = async (deps, project, options = {}) => {
  const target = await projectRemote(deps, project);

  try {
    const state = await pullSnapshot({
      ...sourceOperation(deps, project, target),
      force: options.force,
      log: deps.log,
    });

    return state;
  } catch (error) {
    await alertOnHostKey(deps, target.remote, error);
    throw error;
  }
};

/**
 * What the last pull of a project found, or null before the first.
 *
 * @param {SourcesDeps} deps - Paths
 * @param {Project} project - A file project
 * @returns {Promise<SnapshotState | null>} The state
 */
export const snapshotState = (deps, project) =>
  readSnapshotState(deps.paths.home, project.id);

/**
 * Lists a folder of a remote, relative to its root.
 *
 * @param {SourcesDeps} deps - Services, paths and tools
 * @param {string} idOrName - The remote
 * @param {string} path - A relative folder, '' for the root
 * @returns {Promise<RemoteEntry[]>} The folder's entries
 */
export const browseRemote = async (deps, idOrName, path) => {
  const remote = await deps.services.fileRemotes.get(idOrName);
  const credentials = await deps.services.fileRemotes.revealCredentials(
    remote.id
  );
  const folder = path ? checkPath(path) : '';
  const files = await writeRunFiles(deps.paths.home, remote, credentials);

  try {
    const op = {
      tools: deps.tools,
      remote,
      files,
      password: credentials.password,
    };
    const entries = await (folder
      ? transportOf(remote.kind).list(op, folder)
      : testRemote(op));

    return entries;
  } catch (error) {
    await alertOnHostKey(deps, remote, error);
    throw error;
  } finally {
    await files.dispose();
  }
};

/**
 * The host keys an SSH remote's server offers now, for an admin to compare
 * before pinning one.
 *
 * @param {SourcesDeps} deps - Services and tools
 * @param {string} idOrName - The remote
 * @returns {Promise<HostKey[]>} The keys, with fingerprints
 */
export const scanRemoteKeys = async (deps, idOrName) => {
  const remote = await deps.services.fileRemotes.get(idOrName);

  if (remote.kind === 'smb') {
    throw invalid('Samba remotes have no SSH host key');
  }

  return scanHostKeys(deps.tools, remote);
};

/**
 * Pins the key with the fingerprint an admin confirmed, as the server offers
 * it now. A fingerprint the server does not offer pins nothing.
 *
 * @param {SourcesDeps} deps - Services and tools
 * @param {string} idOrName - The remote
 * @param {{ fingerprint: string, by: string | null }} pin - The fingerprint
 * and who confirmed it
 * @returns {Promise<FileRemote>} The remote
 */
export const pinRemoteKey = async (deps, idOrName, { fingerprint, by }) => {
  const keys = await scanRemoteKeys(deps, idOrName);
  const wanted = fingerprint.trim();
  const key = keys.find(candidate => candidate.fingerprint === wanted);

  if (!key) {
    throw invalid(
      `the server offers no key with fingerprint ${wanted}; it offers ${keys.map(candidate => candidate.fingerprint).join(', ')}`
    );
  }

  return deps.services.fileRemotes.pin(idOrName, { key, by });
};
