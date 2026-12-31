import { seesProject } from '#services/read-scope.mjs';

import {
  ISSUE_PAGE_CONCURRENCY,
  ISSUE_PAGE_TIMEOUT_MS,
} from '../constants.mjs';

/** @import { Job, Services } from '#services/types.d.ts' */
/** @import {IssueSummary} from '#services/issues/types.d.ts' */

/**
 * @param {IssueSummary} item - Stored association without job-specific permissions
 * @returns {string}
 * A key shared by references to the same issue on the same host and repository.
 */
export const issueKey = item =>
  JSON.stringify([
    item.projectId,
    item.connectionId,
    item.endpoint,
    item.host,
    item.domain,
    item.path,
    item.kind,
    item.key,
    item.url,
  ]);

/**
 * The page's issues the caller may see, once each.
 * @param {Pick<Job,'links'>[]} jobs - Current page
 * @param {readonly string[]|null} scope - Readable projects
 * @returns {{ pending: Map<string,IssueSummary>, fresh: Map<string,IssueSummary|null> }}
 * The issues to read, and the answers so far.
 */
const readableIssues = (jobs, scope) => {
  /** @type {Map<string,IssueSummary>} */
  const pending = new Map();
  /** @type {Map<string,IssueSummary|null>} */
  const fresh = new Map();
  for (const job of jobs) {
    for (const issue of job.links?.issues ?? []) {
      if (seesProject(scope, issue.projectId)) {
        pending.set(issueKey(issue), issue);
        fresh.set(issueKey(issue), null);
      }
    }
  }
  return { pending, fresh };
};

/**
 * Share revalidation across the page. Only completed reads can supply metadata.
 * @param {Services} services - Issue service
 * @param {Pick<Job,'links'>[]} jobs - Current page
 * @param {readonly string[]|null} scope - Readable projects
 * @returns {Promise<Map<string,IssueSummary|null>>} The issues that are still
 * readable, null for one the host gave no answer about
 */
export const pageIssues = async (services, jobs, scope) => {
  const { pending, fresh } = readableIssues(jobs, scope);
  if (!pending.size) {
    return fresh;
  }
  const queue = pending.entries();
  let expired = false;
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => {
    expired = true;
    deadline.resolve(undefined);
  }, ISSUE_PAGE_TIMEOUT_MS);
  /** Take one lookup at a time from the shared queue. */
  const worker = async () => {
    for (;;) {
      const next = queue.next();
      if (expired || next.done) {
        return;
      }
      const [key, issue] = next.value;
      let answered = true;
      const links = await services.issues.visibleLinks(
        { issues: [issue] },
        scope,
        () => {
          answered = false;
        }
      );
      const item = links?.issues[0];
      if (expired) {
        return;
      }
      if (item) {
        fresh.set(key, item);
      } else if (answered) {
        fresh.delete(key);
      }
    }
  };
  try {
    await Promise.race([
      Promise.all(
        Array.from(
          { length: Math.min(ISSUE_PAGE_CONCURRENCY, pending.size) },
          worker
        )
      ),
      deadline.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
  return fresh;
};
