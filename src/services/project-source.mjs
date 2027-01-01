import { z } from 'zod';

import { invalid, notFound } from '#core/errors.mjs';
import { redactUrl } from '#core/url.mjs';
import { safeRemote } from '#git/remote.mjs';
import { forReference } from '#store/sql.mjs';

/** @import { createSchema } from './projects.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */

export const gitRef = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/, 'not a valid git ref');

// Plain URLs, scp-style (git@host:org/repo.git) and file:// sources.
// Anything starting with '-' could be read as an option by git, so it is
// refused outright.
export const gitSource = z
  .string()
  .min(1)
  .max(2000)
  .refine(safeRemote, 'use a credential-free Git URL')
  .refine(
    value => !value.startsWith('-') && !/[\s\0]/.test(value),
    'not a valid git url'
  )
  .refine(
    value =>
      /^(https?|ssh|git|file):\/\//.test(value) ||
      /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(value),
    'git source must be an https/ssh/git/file URL or user@host:path'
  )
  .refine(value => {
    if (!value.includes('://')) {
      return true;
    }
    try {
      const url = new URL(value);
      return (
        !url.password &&
        (!url.username || url.protocol === 'ssh:') &&
        !/[?#\\]/.test(value)
      );
    } catch {
      return false;
    }
  }, 'git source must be a valid URL without credentials, query or fragment');

/**
 * Preserve the SSH login used by git, but remove legacy embedded credentials.
 * @param {string} source - Stored git source
 * @returns {string} A source that is safe to keep and show.
 */
const cleanSource = source => {
  const url = URL.parse(source);
  return url?.protocol === 'ssh:' && !url.password ? source : redactUrl(source);
};

/**
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<string[]>} Project names for doctor, never raw URLs
 */
export const credentialProjects = async ({ store }) => {
  const rows = await store.all(
    "SELECT name, source FROM projects WHERE source_kind = 'git'"
  );
  return rows
    .filter(row => cleanSource(row.source) !== row.source)
    .map(row => row.name);
};

export const NO_BRANCH =
  'a file project has no default branch: its jobs start from the snapshot of its remote';

/**
 * The id of the file remote a new file project names, checked to be of the
 * project's kind. A file project never pushes branches: it has no git remote,
 * and its writes go back through an approval. The remote stays until the
 * caller's transaction, which adds the project, ends.
 *
 * @param {ServiceDeps} deps - The store
 * @param {z.output<typeof createSchema>} data - The validated project
 * @returns {Promise<string | null>} The remote id, or null for other kinds
 */
export const remoteOf = async ({ store }, data) => {
  if (!('remote' in data)) {
    return null;
  }

  const row = await store.get(
    `SELECT id, kind FROM file_remotes WHERE id = ? OR name = ?${forReference(store)}`,
    [data.remote, data.remote]
  );

  if (!row) {
    throw notFound(`file remote ${data.remote} not found`);
  }

  if (row.kind !== data.sourceKind) {
    throw invalid(
      `file remote ${data.remote} is ${row.kind}, not ${data.sourceKind}`
    );
  }

  if (data.pushBranches) {
    throw invalid(
      'a file project does not push branches: its changes go back through an approval'
    );
  }

  if (data.defaultBranch) {
    throw invalid(NO_BRANCH);
  }

  return String(row.id);
};
