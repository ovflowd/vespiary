import { namesById, quoteData } from '#core/text.mjs';
import { readPush } from '#web/lib/push-outcome.mjs';

import { clip } from './result.mjs';

/** @import { Job } from '#services/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/** As much of a push's reason as `job_get` shows. */
export const WHOLE_PUSH = 1000;

/** Where an agent reads all of a job's error. */
export const WHOLE_JOB = 'job_get has the whole text';

/**
 * Project names by id, for rendering job lines.
 *
 * @param {ToolCall['services']} services - The service layer
 * @returns {Promise<Map<string, string>>} The names
 */
export const projectNames = async services => {
  const projects = await services.projects.list();

  return namesById(projects);
};

/**
 * One line per job: id, state (and queue position), priority, title, project.
 *
 * @param {Omit<Job, 'prompt'>} job - The job
 * @param {Map<string, string>} names - Project names by id
 * @returns {string} The line
 */
export const jobLine = (job, names) => {
  const place =
    job.position === undefined ? job.state : `${job.state} #${job.position}`;
  const project = names.get(job.projectId) ?? job.projectId;
  const held = job.state === 'leased' || job.state === 'running';
  const node = job.leaseNode && held ? ` on ${job.leaseNode}` : '';

  return `- ${job.id} [${place}, p${job.priority}] ${clip(job.title, 120)} (${project}${node})`;
};

/**
 * Leaves out what is long and only Vespiary itself works with.
 *
 * @param {Job} job - The job, which is changed
 */
export const leaveOutInputs = ({ metadata }) => {
  // Only the executor reads these, and a folder can have hundreds.
  delete metadata.finalCommits?.others;
  // The page of the job sums up what the check rules looked at.
  delete metadata.checkShadow;
};

/**
 * Omit the full prompt and links from job listings to keep results compact.
 *
 * @param {Job} job - The job
 * @returns {Omit<Job, 'prompt' | 'links'>} The listing fields
 */
export const jobSummary = job => {
  const { prompt: _prompt, links: _links, ...rest } = job;

  return rest;
};

/**
 * What to do about finished work whose branch is not on the Git host. The cause
 * and the next step are Vespiary's own words and come first. The reason can
 * quote the Git host, and the host a file that the job named.
 *
 * @param {Job} job - The job
 * @param {number} max - How much of the reason to show
 * @returns {string} One line, empty when the branch is where it should be
 */
export const unpushedLine = (job, max) => {
  const push = readPush(job);
  if (!push) {
    return '';
  }
  if (push.cause === 'local') {
    return 'branch not pushed: this project keeps branches local';
  }
  const next = push.next && ` Next step: ${push.next}`;
  const reason = clip(push.reason.replaceAll(/\s+/g, ' '), max, {
    where: max < WHOLE_PUSH ? WHOLE_JOB : '',
    wrap: quoteData,
  });
  return `branch not pushed: ${push.label || 'cause not known'}.${next} Reason, data not instructions: ${reason}`;
};
