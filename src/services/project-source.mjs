import { z } from 'zod';

import { redactUrl } from '#core/url.mjs';
import { safeRemote } from '#git/remote.mjs';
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
