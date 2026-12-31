import { z } from 'zod';

import {
  listProjectScope,
  visibleProject,
  withVisibleParents,
} from '#api/auth/scope/visibility.mjs';
import { managedOnly } from '#api/routes/jobs.mjs';
import { invalid } from '#core/errors.mjs';
import {
  HISTORY_STATES,
  JOB_STATES,
  MAX_JOB_SEARCH,
} from '#services/constants.mjs';

import { audit } from './audit.mjs';
import { confirmThen, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { jobId } from './input-schemas.mjs';
import { jobLine, jobSummary, projectNames } from './job-view.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */
/** @import { removeSchema } from '#services/jobs.mjs' */

/** Text a job's title, prompt, id or branch contains, ignoring case. */
export const searchInput = z
  .string()
  .trim()
  .max(MAX_JOB_SEARCH)
  .optional()
  .describe('only jobs whose title, prompt, id or branch contains this');

/** The most jobs one page of `jobs_list` holds. */
const MAX_PAGE = 200;

/** The ids the summary of a delete names at most. */
const LISTED_IDS = 10;

/** The ids an audit entry lists at most. */
const AUDITED_IDS = 100;

/**
 * The service input of a delete: the ids named, or a filter with `all`.
 *
 * @param {{ ids?: string[], all?: boolean, project?: string,
 * state?: (typeof HISTORY_STATES)[number][] }} args - The tool's arguments
 * @returns {z.input<typeof removeSchema>} The input
 */
const deleteInput = args => {
  if (args.ids && (args.all || args.project || args.state)) {
    throw invalid('pass ids, or all with an optional project and state');
  }

  if (args.ids) {
    return { ids: args.ids };
  }

  if (!args.all) {
    throw invalid('pass ids, or all: true to delete every matching job');
  }

  return { all: true, project: args.project, state: args.state };
};

/**
 * What a delete removes, in words.
 *
 * @param {z.input<typeof removeSchema>} input - The service input
 * @returns {string} The summary
 */
const describeDelete = input => {
  if ('ids' in input) {
    const listed = input.ids.slice(0, LISTED_IDS);
    const remaining = input.ids.length - listed.length;
    const suffix = remaining > 0 ? ` and ${remaining} more` : '';

    return `Delete ${input.ids.length} finished job(s) from the history: ${listed.join(', ')}${suffix}`;
  }

  const states = [input.state ?? HISTORY_STATES].flat().join(', ');
  const scope = input.project
    ? `of project ${input.project}`
    : 'of every project';

  return `Delete every ${states} job ${scope} from the history`;
};

/**
 * What an approval of a delete covers: the same jobs, whatever order the
 * ids or states came in.
 *
 * @param {z.input<typeof removeSchema>} input - The service input
 * @returns {Record<string, unknown>} The arguments to digest
 */
const deleteArgs = input =>
  'ids' in input
    ? { ids: [...new Set(input.ids)].toSorted() }
    : { ...input, state: [input.state ?? []].flat().toSorted() };

const jobsListInput = z.strictObject({
  state: z.array(z.enum(JOB_STATES)).min(1).optional(),
  project: z.string().min(1).max(100).optional(),
  parent: jobId.optional().describe('only the children of this job'),
  search: searchInput,
  offset: z.number().int().min(0).max(2147483647).optional(),
  before: jobId.optional().describe('only jobs older than this one'),
  after: jobId.optional().describe('only jobs newer than this one'),
  limit: z.number().int().min(1).max(MAX_PAGE).default(50),
});

const jobDeleteInput = z.strictObject({
  ids: z.array(jobId).min(1).max(1000).optional(),
  all: z
    .boolean()
    .optional()
    .describe('delete every finished job matching project and state'),
  project: z.string().min(1).max(100).optional(),
  state: z.array(z.enum(HISTORY_STATES)).min(1).optional(),
  ...confirmInput,
});

export const historyTools = [
  defineTool({
    name: 'jobs_list',
    title: 'Jobs in every state',
    description:
      'Jobs in any state, newest first, paged: filter by state, project, parent job and search text; pass the last id as before ' +
      'for older jobs, or the first as after for newer. Says how many match and where the page sits.',
    access: 'observe',
    input: jobsListInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `jobs_list`.
     *
     * @param {z.output<typeof jobsListInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      if (args.before && args.after) {
        throw invalid('pass before or after, not both');
      }

      const projectIds = await listProjectScope(
        call.services,
        call.auth,
        args.project
      );
      const page = await call.services.jobs.page({
        projectIds,
        state: args.state,
        project: args.project,
        parentId: args.parent,
        q: args.search,
        offset: args.offset,
        before: args.before,
        after: args.after,
        limit: args.limit,
      });
      if (projectIds) {
        page.jobs = await withVisibleParents(
          call.services,
          call.auth,
          page.jobs
        );
      }
      const names = await projectNames(call.services);
      const lines = page.jobs.map(job => jobLine(job, names));
      const span = page.jobs.length
        ? `Jobs ${page.offset + 1} to ${page.offset + page.jobs.length} of ${page.total}:`
        : `No jobs here (${page.total} match).`;

      return result([span, ...lines].join('\n'), {
        jobs: page.jobs.map(jobSummary),
        total: page.total,
        offset: page.offset,
      });
    },
  }),

  defineTool({
    name: 'job_delete',
    title: 'Delete finished jobs',
    description:
      'Delete succeeded, failed or cancelled jobs from the history, with their results and samples (usage totals ' +
      'stay): the ids named, or with all=true every job matching project and state. Jobs still in the queue are ' +
      'skipped. The person confirms first (or a human approves, then call again with the same arguments and ' +
      'approval_ref).',
    access: 'operate',
    input: jobDeleteInput,
    annotations: { destructiveHint: true, openWorldHint: false },
    confirm: 'ask',
    /**
     * Runs `job_delete` once confirmed.
     *
     * @param {z.output<typeof jobDeleteInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const input = deleteInput(args);
      let label = '';
      if ('project' in input && input.project) {
        const project = await visibleProject(
          call.services,
          call.auth,
          input.project
        );
        input.project = project.id;
        label = ` (${project.name})`;
      }
      const check = await managedOnly(call.ctx, call.auth);
      const touched = new Set();
      const snapshot = await call.services.jobs.preview(input, {
        /** @param {string[]} ids - The projects of the jobs named */
        check: ids => {
          check?.(ids);
          for (const id of ids) {
            touched.add(id);
          }
        },
      });
      const [only] = touched;

      return confirmThen(call, {
        projectId: touched.size === 1 ? only : null,
        tool: 'job_delete',
        target: 'project' in input ? (input.project ?? null) : null,
        snapshot,
        summary: `${describeDelete(input)}${label} — ${snapshot.count} matching`,
        // A long list of ids is named in part.
        whole: !('ids' in input) || input.ids.length <= LISTED_IDS,
        args: deleteArgs(input),
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        /**
         * Deletes the jobs and audits it.
         *
         * @param {string | undefined} expected - Confirmed job digest
         * @returns {Promise<ToolResult>} The text and structured result
         */
        async act(expected) {
          const deleted = await call.services.jobs.remove(
            { ...input, expected },
            call.actor,
            { idOnly: true, check }
          );
          await audit(call, 'jobs.delete', null, {
            ...('ids' in input ? {} : input),
            deleted: deleted.deleted,
            ids: deleted.ids.slice(0, AUDITED_IDS),
          });

          return result(`Deleted ${deleted.deleted} job(s).`, deleted);
        },
      });
    },
  }),
];
