import { invalid, notFound } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { lockJob, reload } from '../queue/rows.mjs';
import { seesProject } from '../read-scope.mjs';
import { drainOutcomes, stageOutcome } from './lifecycle.mjs';
import { open } from './open.mjs';
import { closingRefs, issueContext, parseRef, urlItem } from './references.mjs';
import { tasks } from './tasks.mjs';
import { appliesTo, policyOf, write, writeOutcome } from './writes.mjs';

/** @import { linkInput } from './references.mjs' */
/** @import { output } from 'zod' */
/** @import {Job, Project} from '../types.d.ts' */
/**
 * @import {
 *   HostKind,
 *   IssueDeps,
 *   IssueItem,
 *   IssueRepository,
 *   IssueSummary,
 *   JobLinks,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from '../types.d.ts' */
/** @import { ItemKind } from './types.d.ts' */
/** @typedef {readonly string[] | null} Scope */
/** @typedef {{actor:string, via:string}} Writer */
/** @typedef {output<typeof linkInput>} LinkInput */

/**
 * Save the association identity for later revalidation.
 * @param {IssueItem} item - Resolved resource
 * @param {boolean} authorized - Selected through an authorized action
 * @returns {IssueSummary} Stored association
 */
const snapshot = (item, authorized) => ({
  projectId: item.projectId,
  connectionId: item.connectionId,
  host: item.host,
  domain: item.domain,
  ...(item.endpoint ? { endpoint: item.endpoint } : {}),
  path: item.path,
  kind: item.kind,
  key: item.key,
  url: item.url,
  title: '',
  state: null,
  refreshedAt: item.refreshedAt,
  authorized,
});

/**
 * Revalidate stored links against the exact project, connection and resource.
 * @param {IssueDeps} deps - Issue services
 * @param {JobLinks|undefined} links - Stored links
 * @param {Scope} scope - Accessible projects
 * @param {(saved: IssueSummary) => void} [unanswered] - Told of a link whose
 * host could not be asked, which is not a refusal
 * @returns {Promise<JobLinks|undefined>} Fresh associations
 */
const visibleLinks = async (
  { projects, provider },
  links,
  scope,
  unanswered
) => {
  if (!links?.issues.length) {
    return links;
  }
  const issues = [];
  for (const saved of links.issues) {
    if (!seesProject(scope, saved.projectId)) {
      continue;
    }
    try {
      const project = await projects.get(saved.projectId);
      const adapter = await provider(project);
      if (!adapter) {
        unanswered?.(saved);
        continue;
      }
      if (
        adapter.repo.projectId !== saved.projectId ||
        !appliesTo(adapter.repo, saved)
      ) {
        continue;
      }
      const item = await adapter.read(saved.kind, saved.key);
      if (
        item?.kind === saved.kind &&
        item.key === saved.key &&
        item.url === saved.url
      ) {
        issues.push({
          ...snapshot(item, saved.authorized === true),
          title: item.title,
          state: item.state,
        });
      }
    } catch {
      // A linked provider can be unavailable independently of the job.
      unanswered?.(saved);
    }
  }
  return { ...links, issues };
};

/**
 * Project a job for callers without exposing persisted forge snapshots.
 * @param {IssueDeps} deps - Issue services
 * @param {Job} job - Job to serialize
 * @param {Scope} scope - Accessible projects
 * @returns {Promise<Job>} The job with only visible links
 */
const visibleJob = async (deps, job, scope) => {
  const links = await visibleLinks(deps, job.links, scope);
  return { ...job, links };
};

/**
 * Translate a query for one authorized repository.
 * @param {string} text - Full input
 * @param {ReturnType<typeof parseRef>} ref - Parsed shorthand
 * @param {IssueRepository} repo - Authorized source
 * @returns {{ kind: ItemKind, key: string } | null} The
 * matching kind and number, or null
 */
const matchIn = (text, ref, repo) => {
  if (!ref) {
    return urlItem(text, repo);
  }
  if (
    (ref.host && ref.host !== repo.host) ||
    (ref.repo && ref.repo !== repo.path)
  ) {
    return null;
  }
  return { kind: ref.kind, key: ref.number };
};

/**
 * Match a shorthand or a canonical URL against repositories the caller can see.
 * @param {IssueDeps} deps - Issue services
 * @param {Scope} scope - Accessible project ids
 * @param {string} text - URL or issue shorthand
 * @param {Project} [current] - Project for bare references
 * @returns {Promise<IssueItem|null>} Visible resource
 */
const lookup = async ({ projects, provider }, scope, text, current) => {
  const ref = parseRef(text);
  let candidates;
  if (ref && !ref.repo) {
    candidates = current ? [current] : [];
  } else {
    candidates = await projects.list();
  }
  const matches = [];
  for (const project of candidates) {
    if (!seesProject(scope, project.id)) {
      continue;
    }
    const adapter = await provider(project);
    if (!adapter) {
      continue;
    }
    const matched = matchIn(text, ref, adapter.repo);
    if (matched) {
      matches.push({ adapter, matched });
    }
  }
  const selected =
    matches.find(match => match.adapter.repo.projectId === current?.id) ??
    (matches.length === 1 ? matches[0] : undefined);
  return selected
    ? selected.adapter.read(selected.matched.kind, selected.matched.key)
    : null;
};

/**
 * Forward draft terms only after identifying one intended readable repository.
 * @param {IssueDeps} deps - Issue services
 * @param {Scope} scope - Accessible project ids
 * @param {{q:string, repo?:string, project?:string, host?:HostKind, kind?:'issue'|'pull'}} query - Search terms
 * @returns {Promise<IssueItem[]>} The matching items, each once
 */
const search = async (
  { projects, provider },
  scope,
  { q, repo, project, kind, host }
) => {
  if (!project && !repo) {
    return [];
  }
  const matches = [];
  const list = await projects.list();
  for (const entry of list) {
    if (
      !seesProject(scope, entry.id) ||
      (project && ![entry.id, entry.name].includes(project))
    ) {
      continue;
    }
    const adapter = await provider(entry);
    if (
      adapter &&
      (!repo || adapter.repo.path === repo) &&
      (!host || adapter.repo.host === host)
    ) {
      matches.push(adapter);
    }
  }
  if (matches.length !== 1) {
    return [];
  }
  const hits = await matches[0].search(q, kind);
  return [...new Map(hits.map(item => [item.url, item])).values()]
    .toSorted((a, b) => b.updatedAt - a.updatedAt || a.url.localeCompare(b.url))
    .slice(0, 12);
};

/**
 * Resolve enqueue inputs before any job is written.
 * @param {IssueDeps} deps - Issue services
 * @param {LinkInput} input - Requested associations
 * @param {Project} project - Job's project
 * @param {{scope:Scope,authorized?:boolean}} options - Project scope and lifecycle authorization
 * @returns {Promise<JobLinks>} Stored associations
 */
const resolve = async (
  deps,
  { issues, ...grouping },
  project,
  { scope, authorized = true }
) => {
  /** @type {Map<string, IssueSummary>} */
  const linked = new Map();
  for (const ref of new Set(issues)) {
    const item = await lookup(deps, scope, ref, project);
    if (!item || !['issue', 'pull'].includes(item.kind)) {
      throw notFound(`Issue reference unavailable or ambiguous: ${ref}`);
    }
    linked.set(item.url, snapshot(item, authorized));
  }
  return { issues: [...linked.values()], ...grouping };
};

/**
 * Serialize competing link mutations under the job's row lock.
 * @param {IssueDeps} deps - Issue services
 * @param {Pick<Job,'id'|'projectId'|'links'|'metadata'>} job - Job to link
 * @param {IssueSummary[]} items - Additional references
 * @param {Writer} writer - Audit principal
 * @returns {Promise<Job>} The job with its new links
 */
const add = async (deps, job, items, writer) => {
  const { store, tx, audit } = deps;
  await tx.run(async () => {
    const row = await lockJob(deps, job.id);
    /** @type {JobLinks} */
    const links = fromJson(row.issue_links, { issues: [] });
    const byUrl = new Map(links.issues.map(item => [item.url, item]));
    for (const item of items) {
      const existing = byUrl.get(item.url);
      const choice = existing?.discovered && !item.discovered;
      if (!item.authorized && !choice && (existing || byUrl.size >= 20)) {
        continue;
      }
      byUrl.set(item.url, item);
    }
    const merged = [...byUrl.values()];
    if (merged.length > 20) {
      throw invalid('A job can have up to 20 linked issues');
    }
    await store.run('UPDATE jobs SET issue_links = ? WHERE id = ?', [
      toJson({ ...links, issues: merged }),
      job.id,
    ]);
    await audit.record({
      ...writer,
      target: job.id,
      action: 'issue.link',
      data: { count: items.length },
    });
    await tx.append(
      'job.updated',
      { kind: 'job', id: job.id },
      {
        jobIds: [job.id],
        projectIds: [job.projectId],
        to: 'links',
        by: writer.actor,
      }
    );
  });
  return reload(deps, job.id);
};

/**
 * Refresh context in the job's own project only, with the current connection.
 * @param {IssueDeps} deps - Issue services
 * @param {Job} job - Job starting
 * @param {Project} project - Current project
 * @returns {Promise<string>} The context for the prompt, empty when there is
 * none
 */
const context = async ({ provider }, job, project) => {
  const links = (job.links?.issues ?? [])
    .filter(item => item.projectId === project.id && item.kind === 'issue')
    .slice(0, 5);
  if (!links.length) {
    return '';
  }
  const adapter = await provider(project);
  if (!adapter) {
    return '';
  }
  const results = await Promise.allSettled(
    links
      .filter(item => appliesTo(adapter.repo, item))
      .map(item => adapter.read('issue', item.key))
  );
  const items = results.flatMap(result =>
    result.status === 'fulfilled' && result.value?.kind === 'issue'
      ? [result.value]
      : []
  );
  // A job of a task added from an issue has nothing else that says what to do.
  const text = job.metadata.issueTask === true;
  return issueContext(
    items.map(item => ({
      ...item,
      body: text ? item.body : '',
      comments: [],
    }))
  );
};

/**
 * Attach verified closing references after a successful completion.
 * @param {IssueDeps} deps - Issue services
 * @param {Pick<Job,'id'|'projectId'|'links'|'metadata'>} job - Completed job
 * @param {string} text - Job branch and new commit messages
 * @returns {Promise<Pick<Job, 'id' | 'projectId' | 'links' | 'metadata'>>} The
 * job with the links found
 */
const discover = async (deps, job, text) => {
  const { projects, provider } = deps;
  const pr = /** @type {{number?:unknown}|undefined} */ (
    job.metadata.pullRequest
  )?.number;
  const refs = closingRefs(text);
  if (!refs.length && !pr) {
    return job;
  }
  const project = await projects.get(job.projectId);
  const adapter = await provider(project);
  if (!adapter) {
    return job;
  }
  if (typeof pr === 'number' && Number.isSafeInteger(pr) && pr > 0) {
    try {
      const pull = await adapter.read('pull', String(pr));
      if (pull) {
        refs.push(...closingRefs(`${pull.title}\n${pull.body}`));
      }
    } catch {
      deps.log.warn(
        { jobId: job.id },
        'Could not load delivery pull request for issue linking'
      );
    }
  }
  const items = [];
  for (const ref of [...new Set(refs)].slice(0, 20)) {
    try {
      const item = await adapter.read('issue', ref.slice(1));
      if (item?.kind === 'issue') {
        items.push({ ...snapshot(item, false), discovered: true });
      }
    } catch {
      deps.log.warn({ jobId: job.id }, 'Could not verify a discovered issue');
    }
  }
  return items.length
    ? add(deps, job, items, { actor: 'vespiary', via: 'autolink' })
    : job;
};

/**
 * Perform explicitly enabled notifications for an immutable completion identity.
 * @param {IssueDeps} deps - Issue services
 * @param {Pick<Job,'id'|'projectId'|'links'|'metadata'>} job - Completed or landed job
 * @param {'finish'|'landing'} when - Lifecycle event
 * @param {string} commit - Confirmed source or landing commit
 */
const completed = async (deps, job, when, commit) => {
  const { projects, provider } = deps;
  if (!/^[a-f0-9]{7,64}$/i.test(commit) || !job.links?.issues.length) {
    return;
  }
  const project = await projects.find(job.projectId);
  if (!project) {
    return;
  }
  const policy = policyOf(project);
  if (!policy.writes || !hasDeliveries(policy, when)) {
    return;
  }
  const adapter = await provider(project);
  if (!adapter) {
    return;
  }
  let pending = false;
  for (const item of job.links.issues) {
    if (
      item.authorized !== true ||
      item.kind !== 'issue' ||
      item.projectId !== project.id ||
      !appliesTo(adapter.repo, item)
    ) {
      continue;
    }
    try {
      await writeOutcome({ job, when, commit, project, item, policy, deps });
    } catch {
      pending = true;
      deps.log.warn(
        { jobId: job.id, issue: item.key, when },
        'An issue lifecycle update failed'
      );
    }
  }
  if (pending) {
    throw new Error('Pending issue deliveries remain');
  }
};

/**
 * Check which deliveries the project enabled for this outcome.
 * @param {ReturnType<typeof policyOf>} policy - Project issue policy
 * @param {'finish'|'landing'} when - Lifecycle event
 * @returns {boolean} Whether there is something to deliver
 */
const hasDeliveries = (policy, when) =>
  when === 'finish'
    ? policy.commentOnFinish
    : policy.commentOnLanding || policy.closeOnLanding;

/**
 * Share one scoped issue service between queue, API and the orchestrator.
 * @param {IssueDeps} deps - Issue services
 * @returns {BoundOperations<{ visibleLinks: typeof visibleLinks, visibleJob:
 * typeof visibleJob, lookup: typeof lookup, search: typeof search, open:
 * typeof open, resolve:
 * typeof resolve, add: typeof add, tasks: typeof tasks, context: typeof
 * context, write: typeof write, discover: typeof discover, completed: typeof
 * completed, stageOutcome: typeof stageOutcome, drain: (services: IssueDeps) =>
 * Promise<void> }>} The
 * bound issue operations
 */
export const createIssuesService = deps =>
  bindOperations(deps, {
    visibleLinks,
    visibleJob,
    lookup,
    search,
    open,
    resolve,
    add,
    tasks,
    context,
    write,
    discover,
    completed,
    stageOutcome,
    /**
     * Delivers the queued job outcomes to their issues.
     *
     * @param {IssueDeps} services - Issue services
     * @returns {Promise<void>}
     */
    drain: services =>
      drainOutcomes(
        services,
        (...args) => completed(services, ...args),
        (...args) => discover(services, ...args)
      ),
  });
