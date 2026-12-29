import { hash } from 'node:crypto';

import { scrubText } from '#core/scrub.mjs';
import { safeRemote } from '#git/remote.mjs';
import { fromFlag, fromJson, toFlag, toJson } from '#store/columns.mjs';

import { storedOverrides, serializeOverrides } from './merge-policy.mjs';

/** @import {z} from 'zod' */
/** @import {updateSchema} from './projects.mjs' */
/** @typedef {z.output<typeof updateSchema>} ProjectUpdate */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Project } from './types.d.ts' */

/**
 * Whether a node pushes the branches of a project's writing jobs. A node that
 * works for others pushes every Git project's: its clone is its own.
 *
 * @param {Pick<Project, 'pushBranches' | 'sourceKind'>} project - The project
 * @param {string} mode - The node's `cluster.mode`
 * @returns {boolean} True when it does
 */
export const pushesBranches = (project, mode) =>
  project.pushBranches ||
  (mode !== 'standalone' && project.sourceKind === 'git');

/**
 * Maps a `projects` row.
 *
 * @param {Row} row - The row
 * @param {boolean} includeLegacy - Include legacy settings for export and updates
 * @returns {Project} The project
 */
export const toProject = (row, includeLegacy = false) => {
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
    ...(includeLegacy && {
      providerOverrides: storedOverrides(row.provider_overrides, true),
    }),
    revision: Number(row.revision),
    version: hash('sha256', JSON.stringify(project)),
  };
};

/**
 * The columns an update writes, for the fields it sets.
 *
 * @param {ProjectUpdate} data - The validated update
 * @param {Project['providerOverrides']} previous - Original stored overrides
 * @returns {[string, SqlValue][]} Column and value pairs
 */
export const changedColumns = (data, previous) => {
  /** @type {Record<string, SqlValue | undefined>} */
  const columns = {
    source: data.source,
    default_branch: data.defaultBranch,
    setup_command: data.setupCommand,
    review_install:
      data.reviewInstall === undefined ? undefined : toFlag(data.reviewInstall),
    push_branches:
      data.pushBranches === undefined ? undefined : toFlag(data.pushBranches),
    labels: data.labels === undefined ? undefined : toJson(data.labels),
    provider_overrides: serializeOverrides(data.providerOverrides, previous),
    sync: data.sync === undefined ? undefined : toJson(data.sync),
  };

  return /** @type {[string, SqlValue][]} */ (
    Object.entries(columns).filter(([, value]) => value !== undefined)
  );
};
