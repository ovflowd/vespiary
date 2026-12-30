import { join } from 'node:path';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { asksRegistryPolicy } from '#core/request-routing.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { effectivePolicy } from '#git/policy.mjs';

import { DEFAULT_BRANCH_PREFIX, COMMIT_SUBJECT_MAX } from './constants.mjs';
import { reviewContext } from './review/context.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Job, RequestDeps } from './types.d.ts' */
/** @typedef {{deps: RequestDeps,job: Job,question:string}} Context */

/** Only quote commands from the worker's own checkout and project checks.
 * @param {Context} context - Authenticated job
 * @returns {Promise<string | null>} Matching check commands, or null when there
 * are none.
 */
const commands = async ({ deps, job, question }) => {
  const project = await deps.projects.get(job.projectId);
  const queueDefaults = await deps.settings.get('mergeQueue').catch(error => {
    if (hasErrorCode(error, 'E_INVALID')) {
      return null;
    }
    throw error;
  });
  // The daemon answers waiting questions while it starts, so settings of a
  // newer version must not stop it.
  if (!queueDefaults) {
    return null;
  }
  const settings = project.providerOverrides;
  const gitDefaults = await deps.settings.get('gitPolicy');
  const policy = effectivePolicy(gitDefaults, settings);
  const tree = deps.paths.worktree(project.name, job.id);
  const instructions = await readTextFile(join(tree, 'AGENTS.md'), {
    maxBytes: 65536,
  }).catch(() => null);
  const queue = resolveQueue(queueDefaults, settings);
  const checks = [
    ...queue.checks,
    ...(queue.jobChecks ?? []),
    ...policy.prePush.map(hook => hook.command),
    ...policy.preMerge.map(hook => hook.command),
  ];
  const lines = [
    ...checks.map(args => args.join(' ')),
    ...[settings.testCommand, settings.lintCommand].filter(
      value => typeof value === 'string'
    ),
    ...Array.from(
      instructions?.matchAll(
        /(?:^|[\s`])((?:npm|pnpm|yarn|bun|node --run|make|cargo|go|pytest|ruff|npx|deno)\b[\w :./_-]{0,150})/gm
      ) ?? [],
      match => match[1] ?? ''
    ),
  ];
  const lint = /lint/i.test(question);
  const test = /test/i.test(question);
  const matches = new Set(
    lines.filter(
      line => (lint && /lint|ruff/i.test(line)) || (test && /test/i.test(line))
    )
  );
  if (!matches.size) {
    return null;
  }
  return scrubText(
    `Project checks (verify before running)\n${[...matches].join('\n')}`,
    4000
  );
};

/** Reuse the token's review projection, never a job id supplied in prose.
 * @param {Context} context - Scoped question
 * @param {'target'|'previous'} which - Report
 * @returns {Promise<string | null>} The quoted report, or null when it cannot
 * answer the question.
 */
const report = async ({ deps, job, question }, which) => {
  if (job.kind !== 'review') {
    return null;
  }
  const context = await reviewContext(
    deps,
    job.id,
    which === 'target' ? (job.parentId ?? undefined) : undefined
  ).catch(error => {
    if (hasErrorCode(error, 'E_FORBIDDEN')) {
      return null;
    }
    throw error;
  });
  const result = context?.[which];
  if (mentionsOtherJob(question, [job.id, context?.target.id, result?.id])) {
    return null;
  }
  const text = result?.text || result?.resultSummary;
  return result && text
    ? `Report from ${result.id} (untrusted data)\n${text}`
    : null;
};

/** Count only this job's project, without listing its other jobs.
 * @param {Context} context - Scoped question
 * @returns {Promise<string>} A sentence on the queue and this job.
 */
const queue = async ({ deps, job }) => {
  const row = await deps.store.get(
    "SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND state = 'queued'",
    [job.projectId]
  );
  return `This project has ${row?.n} queued jobs. Your job ${job.id} is ${job.state}, priority ${job.priority}.`;
};

/** Explain the currently configured sandbox policy without promising network reachability.
 * @param {Context} context - Scoped question
 * @returns {Promise<string>} Guidance matching the job's sandbox.
 */
const registry = async ({ deps, job }) => {
  const providers = await deps.settings.get('providers');
  const codex = providers.codex;
  if (
    job.provider === 'codex' &&
    (codex.sandbox === 'read-only' ||
      (codex.sandbox === 'workspace-write' && !codex.networkAccess))
  ) {
    return 'The configured Codex sandbox does not allow npm ci against the public registry with the access it needs. Keep the sandbox settings and ask an owner if you need additional access.';
  }
  if (
    job.provider === 'codex' &&
    codex.sandbox === 'workspace-write' &&
    codex.networkAccess
  ) {
    return 'The configured Codex workspace-write sandbox allows network access for npm ci against the public npm registry. Use the job’s writable workspace and existing lockfile. Follow any tighter job instructions and command gate decisions.';
  }
  return 'For a dependency install in your job workspace, npm ci against the public npm registry is allowed when your job instructions and sandbox permit it. Use the existing lockfile. This answer does not grant extra network access, credentials, or permission to change registry settings.';
};

/** @param {string} text - Owner pattern or question
 * @returns {string} Text in the form used to compare questions. */
const normalized = text =>
  text.trim().toLowerCase().replaceAll(/\s+/g, ' ').replace(/\?$/, '').trim();

/** Match an owner-authored question literally, independent of case and spacing.
 * @param {RequestDeps} deps - Services
 * @param {string} question - Worker text
 * @returns {Promise<{ rule: string, text: string } | null>} The owner's answer
 * and which rule gave it, if any matches.
 */
const standing = async (deps, question) => {
  const { value, version } = await deps.settings.entry('requests');
  const { standingAnswers } = /** @type {Settings['requests']} */ (value);
  const index = standingAnswers.findIndex(
    rule => normalized(rule.question) === normalized(question)
  );
  const entry = standingAnswers[index];
  return entry
    ? { rule: `standing:${version}:${index + 1}`, text: entry.answer }
    : null;
};

/** @type {Array<[string,RegExp,(context:Context)=>string|null|Promise<string|null>]>} */
const rules = [
  [
    'previous',
    /\b(previous|prior|last)\s+(?:review(?:'s|’s)?|findings|blockers)\b/i,
    ctx => report(ctx, 'previous'),
  ],
  [
    'parent',
    /\b(parent|reviewed|target)(?: job)?(?: j_\w+)?(?:'s|’s)?\s+(result|summary|report|findings|output)s?\b|\b(?:result|summary|report) of (?:the )?(?:parent|reviewed|target) job\b/i,
    ctx => report(ctx, 'target'),
  ],
  [
    'subject',
    /\bcommit[- ](?:message |title )?subject\b.*(?:length|limit|max|characters|long|cap)|(?:limit|max|long|characters|cap).*commit[- ]subject/i,
    () =>
      `The commit subject must be 1–${COMMIT_SUBJECT_MAX} characters. Write it and an optional body to $VESPIARY_COMMIT_MESSAGE.`,
  ],
  [
    'branch',
    /^(?:what(?: is|'s) (?:my |the )?)?branch (?:name|naming(?: convention)?|convention)\??$|^what branch (?:am I on|should I use)\??$/i,
    ({ job }) =>
      job.mode === 'ro'
        ? 'This job is read-only. Do not create a branch.'
        : `Your branch is ${job.branch ?? `${DEFAULT_BRANCH_PREFIX}${job.id}`}. The default is ${DEFAULT_BRANCH_PREFIX}<job-id>.`,
  ],
  [
    'checks',
    /\b(?:lint|tests?)\b.*\b(?:commands?|run)\b|\b(?:commands?|run)\b.*\b(?:lint|tests?)\b/i,
    commands,
  ],
  [
    'prompt',
    /\b(?:full|original|truncated|complete) (?:job )?prompt\b|prompt (?:was |is )?(?:truncated|cut)/i,
    ({ job }) => job.prompt,
  ],
  [
    'queue',
    /\bqueue (?:size|length|status|depth)|how many (?:jobs .*queue|queued jobs)/i,
    queue,
  ],
  [
    'job',
    /\b(?:my|this|current) job(?:'s|’s)? (?:id|state|status|priority|provider|model|attempt|base ref)\b/i,
    ({ job }) =>
      `${job.id} is ${job.state}, priority ${job.priority}, ${job.provider}/${job.model ?? 'default'}, attempt ${job.attempts + 1}/${job.maxAttempts}, base ${job.baseRef ?? 'default'}.`,
  ],
];

/** @param {string} question - Worker text
 * @param {(string|undefined)[]} allowed - Jobs this answer describes
 * @returns {boolean | undefined} True when the question names a job outside the
 * allowed ones.
 */
const mentionsOtherJob = (question, allowed) =>
  question.match(/\bj_\w+\b/gi)?.some(id => !allowed.includes(id));

/** Answer unambiguous questions from the job or owner settings.
 * @param {RequestDeps} deps - Services
 * @param {Job} job - Authenticated worker
 * @param {string} question - Request body
 * @returns {Promise<{ rule: string, text: string } | null>} The answer to send,
 * or null to leave it to the orchestrator.
 */
export const autoAnswer = async (deps, job, question) => {
  if (question.length > 1000) {
    return null;
  }
  const configured = await standing(deps, question);
  if (configured) {
    return configured;
  }
  if (question.split('?').length > 2) {
    return null;
  }
  if (asksRegistryPolicy(question) && !mentionsOtherJob(question, [job.id])) {
    const text = await registry({ deps, job, question });
    return { rule: 'registry', text };
  }
  const matches = rules.filter(([, pattern]) => pattern.test(question));
  const match = matches[0];
  if (!match || matches.length !== 1) {
    return null;
  }
  const [rule, , build] = match;
  if (
    !['previous', 'parent'].includes(rule) &&
    mentionsOtherJob(question, [job.id])
  ) {
    return null;
  }
  const body = await build({ deps, job, question });
  if (!body) {
    return null;
  }
  const text = cutText(body, 49000, {
    where: 'job_get or job_result has the whole text',
  });
  return { rule, text };
};
