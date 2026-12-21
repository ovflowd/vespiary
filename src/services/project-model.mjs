import { hash } from 'node:crypto';

import { scrubText } from '#core/scrub.mjs';
import { safeRemote } from '#git/remote.mjs';

import { storedOverrides } from './merge-policy.mjs';
import { fromFlag, fromJson } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Project } from './types.d.ts' */

/**
 * Maps a `projects` row.
 *
 * @param {Row} row - The row
 * @returns {Project} The project
 */
export const toProject = row => {
  const project = {
    id: row.id,
    name: row.name,
    sourceKind: row.source_kind,
    source:
      row.source_kind === 'git' && !safeRemote(row.source)
        ? scrubText(row.source, Infinity)
        : row.source,
    defaultBranch: row.default_branch ?? null,
    setupCommand: row.setup_command ?? null,
    reviewInstall: fromFlag(row.review_install),
    pushBranches: fromFlag(row.push_branches),
    labels: fromJson(row.labels, []),
    providerOverrides: storedOverrides(row.provider_overrides),
    remoteId: row.remote_id ?? null,
    sync: fromJson(row.sync, {}),
    createdAt: Number(row.created_at),
  };
  return {
    ...project,
    revision: Number(row.revision),
    version: hash('sha256', JSON.stringify(project)),
  };
};
