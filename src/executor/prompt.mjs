/** @import { Paths } from '#core/types.d.ts' */
/** @import { LeasedJob, Project } from '#services/types.d.ts' */
/** @import { Workspace } from './types.d.ts' */

const SHARED_REPO_RULE =
  '- Git: never set GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR or GIT_INDEX_FILE, not for tests and not for containers ' +
  '(no -e GIT_DIR=...), and never run git config, update-ref, a shallow fetch or a checkout against the shared ' +
  'repository';

const READ_ONLY_RULE =
  '- This is a read-only job: do not modify files. Your final message is the result.';

const CLOSING_RULES = [
  "- Vespiary's MCP tools (when available): report_progress for short progress lines, post_request to ask the " +
    'orchestrator, request_approval before anything risky.',
  '- Finish with a short summary of what you did and anything left open.',
];

/**
 * The rule about the job's branch: how its work is saved.
 *
 * @param {LeasedJob} job - The job
 * @param {Workspace} workspace - Its workspace
 * @param {boolean} push - Whether Vespiary pushes the branch
 * @returns {string | null} The rule, or null for a job without a branch
 */
const branchRule = (job, workspace, push) => {
  if (job.mode === 'ro') {
    return READ_ONLY_RULE;
  }

  if (!workspace.branch) {
    return null;
  }

  return (
    `- You are on branch ${workspace.branch}. Commit there or leave changes uncommitted: Vespiary commits whatever ` +
    `is left when you finish${push ? ' and pushes the branch' : ''}. Do not push yourself.`
  );
};

/**
 * The prompt file an agent gets: Vespiary's rules for the job, then the job's
 * own prompt.
 *
 * @param {Paths} paths - The daemon's paths
 * @param
 * {{ job: LeasedJob, project: Project, workspace: Workspace, push: boolean }}
 * input - The job and where it runs
 * @returns {string} The prompt
 */
export const promptText = (paths, { job, project, workspace, push }) => {
  const files = paths.job(job.id);
  const lines = [
    `You are running Vespiary job ${job.id} ("${job.title}") in project ${project.name}.`,
    `- Work only inside ${workspace.cwd}.`,
    `- Scratch files go under $TMPDIR (${files.scratch}), never /tmp.`,
  ];
  if (workspace.commonDir) {
    lines.push(
      `${SHARED_REPO_RULE} ${workspace.commonDir}: a test fixture that inherits GIT_DIR writes into it.`
    );
  }

  const branch = branchRule(job, workspace, push);
  if (branch) {
    lines.push(branch);
  }

  lines.push(...CLOSING_RULES, '', '---', '', job.prompt);

  return `${lines.join('\n')}\n`;
};
