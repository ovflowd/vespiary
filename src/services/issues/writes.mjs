import { forbidden, invalid } from '#core/errors.mjs';

import { urlFor } from './forge-items.mjs';
import { issuePolicy } from './references.mjs';

/** @import {Job, Project} from '../types.d.ts' */
/**
 * @import {
 *   IssueDeps,
 *   IssuePatch,
 *   IssueRepository,
 *   IssueSummary,
 * } from './types.d.ts'
 */
/** @typedef {{actor:string, via:string}} Writer */

/**
 * Read the opt-in policy on a project.
 * @param {Project} project - Saved project
 * @returns {ReturnType<typeof issuePolicy.parse>} The project's issue policy
 */
export const policyOf = project =>
  issuePolicy.parse(project.providerOverrides.issues ?? {});

/**
 * Reject writes before requesting human approval.
 * @param {Project} project - Issue project
 * @returns {ReturnType<typeof policyOf>} The project's issue policy
 */
export const assertIssueWrites = project => {
  const policy = policyOf(project);
  if (!policy.writes) {
    throw forbidden('Issue writes are disabled for this project');
  }
  return policy;
};

/**
 * Avoid repointing a saved association if an operator changes account or remote.
 * @param {IssueRepository} repo - Current source
 * @param {IssueSummary} item - Stored association
 * @returns {boolean} Whether the association still holds
 */
export const appliesTo = (repo, item) =>
  repo.connectionId === item.connectionId &&
  repo.endpoint !== undefined &&
  repo.endpoint === item.endpoint &&
  repo.path === item.path &&
  repo.host === item.host &&
  repo.domain === item.domain &&
  repo.projectId === item.projectId &&
  urlFor(repo, item.kind, item.key) === item.url;

/**
 * Execute an external mutation after opt-in and repository checks. Persist
 * the attempt first since the host can accept a request before a timeout.
 * @param {IssueDeps} deps - Issue services
 * @param {Project} project - Issue project
 * @param {{key:string, saved?:IssueSummary, change:{body:string,approved?:boolean,preview?:boolean}|IssuePatch}} input - Target and mutation
 * @param {Writer} writer - Audit principal
 * @returns {Promise<{ status: string, target: string, body?: string }>} What
 * was written, or the draft
 */
export const write = async (
  { provider, audit },
  project,
  { key, change, saved },
  writer
) => {
  const policy = assertIssueWrites(project);
  if (!/^[1-9]\d{0,14}$/.test(key)) {
    throw invalid('Expected an issue number');
  }
  const adapter = await provider(project);
  if (!adapter || (saved && !appliesTo(adapter.repo, saved))) {
    throw forbidden('No issue provider grant for this project');
  }
  const target = `${project.id}#${key}`;
  const action = 'body' in change ? 'issue.comment' : 'issue.update';
  if (
    'body' in change &&
    !change.approved &&
    (change.preview || policy.comments === 'draft')
  ) {
    return { status: 'draft', target, body: change.body };
  }
  await audit.record({ ...writer, action: `${action}.attempt`, target });
  if ('body' in change) {
    await adapter.comment(key, change.body);
  } else {
    await adapter.update(key, change);
  }
  await audit.record({ ...writer, action, target });
  return { status: 'written', target };
};

/**
 * Keep each confirmed external operation from being replayed.
 * @param {{job:Pick<Job,'id'|'metadata'>,when:'finish'|'landing',commit:string,project:Project,item:IssueSummary,policy:ReturnType<typeof policyOf>,deps:IssueDeps}} ctx - Confirmed event
 */
export async function writeOutcome({
  job,
  when,
  commit,
  project,
  item,
  policy,
  deps,
}) {
  const comment =
    when === 'finish' ? policy.commentOnFinish : policy.commentOnLanding;
  /** @type {Array<IssuePatch|{body:string}>} */
  const actions = [];
  const pr = /** @type {{number?:unknown}|undefined} */ (
    job.metadata.pullRequest
  )?.number;
  const suffix =
    typeof pr === 'number' && Number.isSafeInteger(pr) ? ` in PR #${pr}` : '';
  if (comment && policy.comments === 'send') {
    actions.push({
      body: `Vespiary ${when === 'finish' ? 'finished at' : 'landed'} commit ${commit}${suffix} (job ${job.id}).`,
    });
  }
  if (when === 'landing' && policy.closeOnLanding) {
    actions.push({ state: 'closed' });
  }
  let failed = false;
  for (const change of actions) {
    const key = JSON.stringify([
      job.id,
      item.url,
      when,
      commit,
      Object.keys(change),
    ]);
    try {
      await deliver(deps, { project, item }, key, change);
    } catch {
      failed = true;
    }
  }
  if (failed) {
    throw new Error('Pending issue operations remain');
  }
}

/**
 * Persist the operation before dispatch. A timeout or crash may leave a
 * successful comment pending, so check the discussion before another POST.
 * @param {IssueDeps} deps - Issue services
 * @param {{project:Project,item:IssueSummary}} target - Authorized issue
 * @param {string} key - Stable outcome and action identity
 * @param {IssuePatch|{body:string}} change - Independent mutation
 */
async function deliver(deps, { project, item }, key, change) {
  const { store, clock } = deps;
  const claim = await store.run(
    'INSERT INTO issue_deliveries (key, pending, created_at) VALUES (?, 1, ?) ON CONFLICT (key) DO NOTHING',
    [key, clock.now()]
  );
  let confirmed = false;
  if (!claim.changes) {
    const row = await store.get(
      'SELECT pending FROM issue_deliveries WHERE key = ?',
      [key]
    );
    if (!row?.pending) {
      return;
    }
    if ('body' in change) {
      const adapter = await deps.provider(project);
      if (!adapter || !appliesTo(adapter.repo, item)) {
        throw forbidden('Issue repository changed');
      }
      confirmed = await adapter.hasComment(item.key, change.body);
    }
  }
  if (!confirmed) {
    await write(
      deps,
      project,
      { key: item.key, change, saved: item },
      { actor: 'vespiary', via: 'issue-lifecycle' }
    );
  }
  await store.run('UPDATE issue_deliveries SET pending = 0 WHERE key = ?', [
    key,
  ]);
}
