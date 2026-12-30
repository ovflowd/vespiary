import { applyRemoval } from '#git/queue/removal.mjs';
import { pingStore } from '#store/index.mjs';

import { createAccountsService } from './accounts.mjs';
import { createApprovalsService } from './approvals.mjs';
import { createAuditService } from './audit.mjs';
import { createBackupService } from './backup.mjs';
import { createBoardService } from './board.mjs';
import { createCiService } from './ci.mjs';
import { createEventsLogService } from './events-log.mjs';
import { createFileRemotesService } from './file-remotes.mjs';
import { createGitService } from './git.mjs';
import { createIntegrationCacheService } from './integration-cache.mjs';
import { forgeProviders } from './issues/forge.mjs';
import { createIssuesService } from './issues/index.mjs';
import { createJobComments } from './issues/job-comments.mjs';
import { createJobsService } from './jobs.mjs';
import { createKvService } from './kv.mjs';
import { createLeasesService } from './leases.mjs';
import { createLogsService } from './logs/index.mjs';
import { createMemoriesService } from './memories.mjs';
import { createNodesService } from './nodes.mjs';
import { createNotificationLock } from './notification-lock.mjs';
import { DIGEST_PENDING, DIGEST_SENT, inboxOf } from './notifications.mjs';
import { withAccessFeed } from './people-access.mjs';
import { createPeopleService } from './people.mjs';
import { createProjectsService } from './projects.mjs';
import { createQueueService } from './queue.mjs';
import { createRequestsService } from './requests.mjs';
import { createReviewService } from './review/autopilot.mjs';
import { createFollowupsService } from './review/followups.mjs';
import { createRunnersService } from './runners.mjs';
import { createSamplesService } from './samples.mjs';
import { createSecretsService } from './secrets.mjs';
import { createSettingsService } from './settings.mjs';
import { createSourceWritesService } from './source-writes.mjs';
import { createTermsService, verifyDecisionTerms } from './terms.mjs';
import { createTokensService } from './tokens.mjs';
import { createTransactor } from './transactor.mjs';
import { createTunnelSessions } from './tunnel-sessions.mjs';
import { createUsageWindowsService } from './usage-windows.mjs';
import { createUsageService } from './usage.mjs';
import { createWebChatService } from './web-chat.mjs';
import { createWebSessionsService } from './web-sessions.mjs';

/** @import { Store } from '#store/types.d.ts' */
/**
 * Resolve only live, currently authorized sources for Dashboard chat digests.
 * @param {Services['kv']} kv - Shared delivery state
 * @param {ServiceDeps['clock']} clock - Current time
 * @param {() => Services} services - Initialized services
 * @returns {(person:Person) => ReturnType<typeof inboxOf>} A scoped digest reader
 */
const digestInbox = (kv, clock, services) => async person => {
  const id = `person:${person.id}:web`;
  const [pending, sent] = await Promise.all([
    kv.get(DIGEST_PENDING, id),
    kv.get(DIGEST_SENT, id),
  ]);
  const keep = new Set([...Object.keys(pending ?? {}), ...(sent ?? [])]);
  return inboxOf(services(), person, clock.now(), { limit: Infinity, keep });
};

/**
 * @import {
 *   ApprovalsDeps,
 *   CreateServicesOptions,
 *   Person,
 *   ServiceDeps,
 *   Services,
 *   Job,
 * } from './types.d.ts'
 */

/**
 * Wires every service over one store, event bus and transactor.
 *
 * @param {CreateServicesOptions} options - The store, event bus, logger,
 * clock, master key, paths and node id, plus queue and approval tuning
 * @returns {Services} The services
 */
export const createServices = options => {
  const { store, events, log, clock, secrets, paths, nodeId } = options;
  const tx = createTransactor({ store, events, nodeId, clock });
  const deps = { store, events, log, clock, secrets, nodeId, tx };
  const services = createWorkflowServices(deps, options, {
    /** @param {Parameters<ApprovalsDeps['verifyTerms']>} args - Receipt
     * @returns {Promise<boolean>} Whether it applies */
    verifyTerms: (...args) => verifyDecisionTerms(result, ...args),
    /** @param {Parameters<ApprovalsDeps['removeEntry']>[0]} approval - Confirmed removal
     * @returns {Promise<void>} */
    removeEntry: approval =>
      applyRemoval({ services: result, clock }, approval),
  });
  const {
    secrets: secretsService,
    settings,
    projects,
    approvals,
    queue,
  } = services;
  const kv = createKvService(deps);
  const { audit, people } = services;
  const requestServices = { paths, projects, settings, approvals, audit };

  /** @type {Services} */
  const result = {
    ...services,
    secrets: secretsService,
    ci: createCiService(deps),
    jobComments: createJobComments(deps),
    jobs: createJobsService({ ...deps, paths }, { projects }),
    requests: createRequestsService({ ...deps, ...requestServices, people }),
    board: createBoardService(deps),
    memories: createMemoriesService(deps, settings),
    runners: createRunnersService(deps, {
      secrets: secretsService,
      queue,
      approvals,
    }),
    fileRemotes: createFileRemotesService({ ...deps, secretsService }),
    sourceWrites: createSourceWritesService(deps),
    integrationCache: createIntegrationCacheService(deps),
    webChat: createWebChatService({
      ...deps,
      people,
      inbox: digestInbox(kv, clock, () => result),
    }),
    usage: createUsageService(deps),
    usageWindows: createUsageWindowsService(deps),
    samples: createSamplesService(deps),
    nodes: createNodesService(deps),
    tunnelSessions: createTunnelSessions(deps),
    tokens: createTokensService(deps),
    terms: createTermsService(deps, { kv, audit }),
    eventsLog: createEventsLogService(deps),
    logs: createLogsService(deps),
    webSessions: createWebSessionsService(deps, { people }),
    kv,
    withNotificationLock: createNotificationLock(deps),
    leases: createLeasesService(deps),
    health: storeHealth(store),
    backup: createBackupService({ store, paths, clock }),
  };
  return result;
};

/**
 * Wires the project, approval, queue and review services together.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @param {CreateServicesOptions} options - Paths and workflow tuning
 * @param {Pick<ApprovalsDeps,'verifyTerms'|'removeEntry'>} actions - Decisions needing the assembled services
 * @returns {Pick<Services, 'settings' | 'projects' | 'accounts' | 'issues' |
 * 'audit' | 'people' | 'secrets' | 'git' | 'approvals' | 'queue' | 'followups'
 * | 'reviews'>} The services that depend on one another.
 */
const createWorkflowServices = (deps, options, actions) => {
  const { paths } = options;
  const secretsService = createSecretsService(deps);
  const settings = createSettingsService(deps, { secrets: secretsService });
  const git = createGitService(deps, { secrets: secretsService });

  const projectDeps = { ...deps, settings, paths, git, secretsService };
  const projects = createProjectsService(projectDeps);
  const accounts = createAccountsService(
    { ...deps, paths },
    { secrets: secretsService }
  );
  const services = { settings, projects, accounts };
  /** @type {ApprovalsDeps['queue']} */
  const queueActions = {
    /**
     * @param {Parameters<ApprovalsDeps['queue']['cancel']>} args - Job and actor
     * @returns {Promise<Job>} The cancelled job.
     */
    cancel: (...args) => queue.cancel(...args),
    /**
     * @param {Parameters<ApprovalsDeps['queue']['resume']>} args - Job, actor and options
     * @returns {Promise<Job>} The resumed job.
     */
    resume: (...args) => queue.resume(...args),
    /**
     * @param {Parameters<ApprovalsDeps['queue']['setModel']>} args - Job, target and actor
     * @returns {Promise<Job>} The job with its new target.
     */
    setModel: (...args) => queue.setModel(...args),
  };
  const { clock, log, events } = deps;
  const audit = createAuditService(deps);
  const people = withAccessFeed(log, events, createPeopleService(deps));
  const provider =
    options.issueProvider ??
    forgeProviders({
      services: { git, secrets: secretsService, settings },
      clock,
      paths,
      log,
    });
  const issues = createIssuesService({ ...deps, projects, audit, provider });
  const kv = createKvService(deps);
  const approvals = createApprovalsService(
    projectDeps,
    { ...services, kv, queue: queueActions, ...actions },
    options.approvals
  );
  const queue = createQueueService(
    { ...deps, paths },
    { ...services, approvals, issues, people },
    options.queue
  );
  return {
    ...services,
    issues,
    audit,
    people,
    secrets: secretsService,
    git,
    approvals,
    queue,
    followups: createFollowupsService({ ...deps, projects, settings }, queue),
    reviews: createReviewService({
      ...projectDeps,
      ...services,
      kv,
      approvals,
      queue,
    }),
  };
};

/** Expose store diagnostics without giving callers the store.
 * @param {Store} store - Database
 * @returns {Services['health']} The health checks backed by this store.
 */
const storeHealth = store => ({
  /**
   * Checks that the store answers.
   *
   * @returns {Promise<void>}
   */
  ping: async () => {
    await pingStore(store);
  },

  /**
   * Which of a SQLite store's files this process holds without SQLite's
   * lock, or has open though they were deleted.
   *
   * @returns {ReturnType<Store['inspectFiles']>} Null where it cannot
   * tell
   */
  files: () => store.inspectFiles(),
});
