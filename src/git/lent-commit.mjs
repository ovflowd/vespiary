import { commitMessage } from '#executor/finalize.mjs';

import { asBytes, storedIdent } from './commit-payload.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { Expected } from './queue/types.d.ts' */
/** @import { CommitPayload, Ident } from './commit-payload.mjs' */
/** @import { CommitContext, GitProfileRecord } from './types.d.ts' */

/**
 * @typedef {object} Planned
 * @property {string} tree - Content
 * @property {string[]} parents - Commits below it, in order
 * @property {string | null} author - The author line, or null for the profile
 * @property {string} message - The bytes of the message
 */

/**
 * @param {Ident} ident - Who a commit names
 * @param {GitProfileRecord} profile - The project's identity
 * @returns {boolean} Whether they are the same
 */
const isProfile = (ident, profile) =>
  ident.name === storedIdent(profile.userName) &&
  ident.email === storedIdent(profile.userEmail);

/**
 * The message of a commit the executor writes itself, exactly as it composes
 * it: the approved title, the job and the trailers of the project.
 *
 * @param {Pick<Services, 'settings'>} services - The provider settings
 * @param {CommitContext} work - The candidate job and its
 * project
 * @param {string} title - The approved title
 * @returns {Promise<string>} Its bytes
 */
const composed = async ({ settings }, { job, project }, title) => {
  const providers = /** @type {Record<string, { model?: string | null }>} */ (
    await settings.get('providers')
  );
  const message = await commitMessage({
    job: { id: job.id, provider: job.provider, title },
    model: job.model ?? providers[job.provider]?.model ?? null,
    trailers: project.providerOverrides.commitTrailers,
    agent: job.createdBy === 'merge-queue' ? job.metadata.assisted : undefined,
  });

  return asBytes(message);
};

/**
 * The next commit of a plan, complete.
 *
 * @param {Pick<Services, 'settings'>} services - The provider settings
 * @param {CommitContext} work - The candidate job and its
 * project
 * @param {Expected & { parents: string[], title?: string }} expected - What
 * the queue recorded
 * @returns {Promise<Planned>} What the payload has to be
 */
export const plannedCommit = async (services, work, expected) => {
  const { tree, parents, author, title } = expected;
  let { message } = expected;
  if (message === undefined) {
    message = await composed(services, work, title ?? '');
  }

  return { tree, parents, author, message };
};

/**
 * Where the owner looks first for each part of a commit that differs. Nodes of
 * one version make the same commit unless Vespiary's own settings differ, or
 * Git merges there with a driver of its user. An older node also obeys other
 * Git settings of that user.
 */
const CAUSES = /** @type {const} */ ({
  tree: "Git on the node that built it merged or filtered the files differently: look for a merge driver, a filter or an attributes file in the Git settings of the daemon's user there",
  parents: 'The node that built it started from another commit',
  author:
    "Look at the name and email the node that built it commits with, and at author.* in the Git settings of the daemon's user there",
  committer:
    "Look at the name and email the node that built it commits with, and at committer.* in the Git settings of the daemon's user there",
  message:
    "Look at the commit trailers of the node that built it, and at commit.cleanup and the hooks in the Git settings of the daemon's user there",
});

/**
 * @param {keyof typeof CAUSES} part - What differs
 * @param {string} jobId - The candidate job
 * @returns {string} The refusal, with the part in front
 */
export const refusal = (part, jobId) =>
  `the ${part} of this commit is not what the merge queue prepared for job ${jobId}. ${CAUSES[part]}`;

/**
 * Compares a commit with the one the queue planned. Everything that decides
 * what the commit is has to match, byte for byte: content, parents, who made
 * it, whose change it is and what it says. Only the times are the node's.
 *
 * @param {CommitPayload} commit - What Git asks to sign
 * @param {Planned} planned - The planned commit
 * @param {GitProfileRecord} profile - The project's identity
 * @returns {keyof typeof CAUSES | null} What differs, or null
 */
export const difference = (commit, planned, profile) => {
  const { author } = planned;
  const checks = /** @type {const} */ ([
    ['tree', commit.tree === planned.tree],
    ['parents', commit.parents.join(' ') === planned.parents.join(' ')],
    ['committer', isProfile(commit.committer, profile)],
    [
      'author',
      author === null
        ? isProfile(commit.author, profile)
        : commit.author.line === author,
    ],
    ['message', commit.message === planned.message],
  ]);

  return checks.find(([, same]) => !same)?.[0] ?? null;
};
