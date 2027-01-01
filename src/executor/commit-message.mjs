import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';
import {
  agentIdentity,
  namesAgentCoAuthor,
} from '#providers/agent-identity.mjs';
import { COMMIT_SUBJECT_MAX } from '#services/constants.mjs';

import {
  typedHistory,
  workMessage,
  recentSubjects,
} from './commit-subject.mjs';

/** @import {Project} from '#services/types.d.ts' */
/** @import {FinalizeInput,WorkspaceContext,GitOptions} from './types.d.ts' */
/** @typedef {Pick<FinalizeInput['job'],'title'|'id'|'provider'> & Partial<Pick<FinalizeInput['job'],'metadata'|'autopilot'>>} Work */
/** @typedef {{provider:string,model:string|null,identity?:string}} Agent */

const ASSISTED = /^assisted-by$/i;

/**
 * @param {Pick<Project,'providerOverrides'>} project - The job's project
 * @returns {boolean} Whether its commits say which agent assisted, which takes
 * the place of the agent's co-author lines
 */
export const namesAgent = ({ providerOverrides }) =>
  Object.keys(providerOverrides?.commitTrailers ?? {}).some(key =>
    ASSISTED.test(key)
  );

/**
 * @param {Pick<Project,'providerOverrides'>} project - The job's project
 * @returns {boolean} Whether a trailer takes `{agent}`, which earlier releases
 * commit as it is
 */
export const writesAgent = ({ providerOverrides }) =>
  Object.values(providerOverrides?.commitTrailers ?? {}).some(
    value => typeof value === 'string' && value.includes('{agent}')
  );

/**
 * @param {string} value - Configured trailer value
 * @param {Agent} agent - Who did the work
 * @returns {string} The value with its placeholders filled in
 */
const filled = (value, agent) =>
  value
    .replaceAll('{provider}', () => agent.provider)
    .replaceAll('{model}', () => agent.model ?? 'default')
    .replaceAll(
      '{agent}',
      () => agent.identity ?? agentIdentity(agent.provider, agent.model)
    );

/** @param {Work} job - Job with any recorded parent subject
 * @returns {string} Title before the queue added its labels */
function fallbackTitle(job) {
  const inherited = job.metadata?.workSubject;
  return job.metadata?.fixOf && typeof inherited === 'string'
    ? inherited
    : (job.autopilot?.rootTitle ?? job.title);
}
const reserved =
  /^[^\S\n]*(?:co-authored-by|reviewed-by|approved-by|signed-off-by|vespiary-[\w-]*|assisted-by)[^\S\n]*[:=]/im;
const unsafe = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

/**
 * @param {string} value - Message or trailer
 * @returns {boolean}
 * False for unsafe controls other than permitted line and tab separators.
 */
const clean = value => !unsafe.test(value.replaceAll(/[\n\t]/g, ''));

/**
 * @param {string|null} raw - File contents
 * @param {string} title - Fallback subject
 * @param {string[]} names - Configured trailers
 * @param {boolean} typed - Project uses Conventional Commits
 * @returns {string}
 * The fallback when the supplied subject or body fails validation.
 */
const messageText = (raw, title, names, typed) => {
  const keys = new Set(names.map(name => name.toLowerCase()));
  /**
   * @param {string} value - Agent input or title
   * @returns {boolean}
   * False when the text contains a reserved marker or managed trailer.
   */
  const safeText = value =>
    clean(value) &&
    !reserved.test(value) &&
    !value
      .split('\n')
      .some(line => keys.has(line.split(/[:=]/, 1)[0].trim().toLowerCase()));
  const subject = raw?.split('\n', 1)[0].trim() ?? '';
  if (
    raw &&
    subject &&
    [...subject].length <= COMMIT_SUBJECT_MAX &&
    safeText(raw)
  ) {
    if (!typed) {
      return raw.trim();
    }
    const normalized = workMessage(raw, true);
    if (safeText(normalized)) {
      return normalized;
    }
  }
  const fallback = workMessage(title, typed);
  return safeText(title) && safeText(fallback)
    ? fallback
    : workMessage('Job changes', typed);
};

/**
 * Reads bounded agent input without following links and appends trusted trailers.
 * @param {Pick<FinalizeInput,'messagePath'|'model'|'trailers'> & {typed?:boolean,job:Work,agent?:Agent}} input - Commit context, and who did the work where the job itself did not
 * @returns {Promise<string>} The message
 */
export const commitMessage = async input => {
  const { job, messagePath } = input;
  let raw = null;
  if (messagePath) {
    raw = await readTextFile(messagePath, { maxBytes: 65537 }).catch(
      () => null
    );
  }
  const trailers = z
    .record(z.string().regex(/^[\w-]+$/), z.string().max(512))
    .safeParse(input.trailers);
  const title = fallbackTitle(job);
  const agent = input.agent ?? {
    provider: job.provider,
    model: input.model ?? null,
  };
  const lines = [
    messageText(
      raw,
      title,
      Object.keys(trailers.data ?? {}),
      Boolean(input.typed)
    ),
    '',
    `Vespiary-Job: ${job.id}`,
  ];
  for (const [key, value] of Object.entries(trailers.data ?? {})) {
    if (
      /^(?:co-authored-by$|reviewed-by$|approved-by$|signed-off-by$|vespiary-)/i.test(
        key
      )
    ) {
      throw new Error('Reserved commit trailer');
    }
    const expanded = filled(value, agent);
    if (expanded.includes('\n')) {
      throw new Error('Invalid multiline trailer');
    }
    lines.push(`${key}: ${expanded}`);
  }
  const message = lines.join('\n');
  if (
    !clean(message) ||
    job.id.includes('\n') ||
    Buffer.byteLength(message) > 65536
  ) {
    throw new Error('Invalid or oversized commit message');
  }
  return message;
};

/**
 * @param {string} body - A commit from the empty line before its message on
 * @param {string} line - The project's Assisted-by line
 * @returns {string} It with that line in place of agent co-author lines
 */
const assisted = (body, line) => {
  if (!body.startsWith('\n\n')) {
    return body;
  }
  const lines = body.slice(2).trimEnd().split('\n');
  const claimed = lines.filter(text => /^assisted-by:/i.test(text));
  const kept = lines.filter(
    text => !namesAgentCoAuthor(text) && !claimed.includes(text)
  );
  const dropped = lines.length - kept.length;
  if (dropped === 1 && claimed[0] === line) {
    return body;
  }
  const text = kept
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trimEnd();
  const paragraphs = text.split('\n\n');
  const trailers =
    paragraphs.length > 1 &&
    paragraphs
      .at(-1)
      ?.split('\n')
      .every(row => /^[a-z][\w-]*: /i.test(row));

  return `\n\n${text}${trailers ? '\n' : '\n\n'}${line}\n`;
};

/**
 * What corrects the commits a job's agent made itself, before they are signed.
 * A merge queue job carries reviewed commits, which stay as they are.
 *
 * @param {Pick<FinalizeInput,'job'|'model'|'trailers'>} input - The finished job
 * @returns {((body: string) => string) | undefined} Takes and returns the bytes
 * of a commit from its message on, one character each. Undefined where commits
 * name no agent
 */
export const assistedRewrite = ({ job, model, trailers }) => {
  const entry = Object.entries(trailers ?? {}).find(([key]) =>
    ASSISTED.test(key)
  );
  if (!entry || job.createdBy === 'merge-queue') {
    return undefined;
  }
  const [key, value] = entry;
  const agent = { provider: job.provider, model: model ?? null };
  const line = `${key}: ${filled(String(value), agent)}`;
  if (!clean(line) || line.includes('\n')) {
    return undefined;
  }
  const bytes = Buffer.from(line).toString('latin1');

  return body => assisted(body, bytes);
};

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Job and checkout
 * @param {GitOptions} options - Worktree options
 * @returns {Promise<string>} The message to sign */
export async function leftoverMessage(context, input, options) {
  const { job } = input;
  if (
    job.createdBy === 'merge-queue' &&
    typeof job.metadata.mergeMessage === 'string'
  ) {
    return commitMessage({
      ...input,
      messagePath: undefined,
      agent: job.metadata.assisted,
      job: {
        id: job.id,
        provider: job.provider,
        title: job.metadata.mergeMessage,
      },
    });
  }
  // The job's own branch can hold untyped subjects, which each new commit
  // would then copy.
  const target = input.workspace.baseCommit ?? 'HEAD';
  const recent = await context
    .run(recentSubjects(target), options)
    .catch(() => '');
  return commitMessage({ ...input, typed: typedHistory(recent) });
}
