import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { redactUrl } from '#core/url.mjs';
import { resolveAccount } from '#git/grant.mjs';
import { assertJobTools } from '#git/job-tools.mjs';
import { parseRemote, safeRemote } from '#git/remote.mjs';

/** @import { GitService, Project, ServiceDeps } from './types.d.ts' */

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
 * Decide whether to revisit a mapping without revalidating legacy job
 * tools on unrelated edits.
 *
 * @param {Project} current - Project before the edit
 * @param {string} source - New source
 * @param {string | null | undefined} choice - Account override, if supplied
 * @returns {boolean} Whether the account or endpoint changed
 */
const accountChanged = (current, source, choice) => {
  if (choice !== undefined) {
    if (current.sourceKind !== 'git') {
      throw invalid('only Git projects have a Git account');
    }
    return true;
  }
  return (
    current.sourceKind === 'git' &&
    current.source !== source &&
    parseRemote(current.source)?.host !== parseRemote(source)?.host
  );
};

/**
 * Apply the account choice in the project transaction. A move without a
 * choice falls back to the new endpoint's default, even for API clients
 * that only send the URL.
 *
 * @param {GitService} git - Accounts and mappings
 * @param {Project} current - Project before the edit
 * @param {{source?: string, gitAccount?: string | null}} patch - Project changes
 */
export const remapGit = async (git, current, patch) => {
  const source = patch.source ?? current.source;
  if (!accountChanged(current, source, patch.gitAccount)) {
    return;
  }
  const repo = parseRemote(source);
  const mapping = await git.getMapping(current.id);
  const accountId = patch.gitAccount ?? null;
  const { account } = await resolveAccount({ git }, { accountId }, repo);
  if (account && account.host !== repo?.host) {
    throw invalid('Git account must match the repository host and port');
  }
  if (mapping?.tools) {
    assertJobTools({ account, repo });
  }
  if (accountId !== (mapping?.accountId ?? null)) {
    await git.setMapping(current.id, {
      accountId,
      profileId: mapping?.profileId,
      tools: mapping?.tools,
    });
  }
};

/**
 * Preserve the SSH login used by git, but remove legacy embedded credentials.
 * @param {string} source - Stored git source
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
