import { bindOperations } from '#core/operations.mjs';
import { applyRemoval } from '#git/queue/removal.mjs';
import { pingStore } from '#store/index.mjs';

import { createAccountsService } from './accounts.mjs';
import { createApprovalsService } from './approvals.mjs';
import { createAuditService } from './audit.mjs';
import { createBackupService } from './backup.mjs';
import { createBoardService } from './board.mjs';
import { createCheckHistoryService } from './check-history.mjs';
import { explain, overview } from './check-overview.mjs';
import { createCiService } from './ci.mjs';
import { createEventsLogService } from './events-log.mjs';
import { createFileRemotesService } from './file-remotes.mjs';
import { createForwardsService } from './forwards.mjs';
import { createGitService } from './git.mjs';
import { createGroupsService } from './groups.mjs';
import { createIntegrationCacheService } from './integration-cache.mjs';
import { forgeProviders } from './issues/forge.mjs';
import { createIssuesService } from './issues/index.mjs';
import { createJobComments } from './issues/job-comments.mjs';
import { hasSearchIndex } from './job-search.mjs';
import { createJobsService } from './jobs.mjs';
import { createJoinCodesService } from './join-codes.mjs';
import { createKvService } from './kv.mjs';
import { createLeasesService } from './leases.mjs';
import { createLogsService } from './logs/index.mjs';
import { createMemoriesService } from './memories.mjs';
import { createNodeCopiesService } from './node-copy.mjs';
import { createNodesService } from './nodes.mjs';
import { createNotificationLock } from './notification-lock.mjs';
import { inboxOf } from './notifications.mjs';
import { withAccessFeed } from './people-access.mjs';
import { checkedWrites } from './people-basics.mjs';
import { createPeopleService } from './people.mjs';
import { createPrivateChatService } from './private-history.mjs';
import { createProjectsService } from './projects.mjs';
import { createPushDevices } from './push-devices.mjs';
import { createQueueService } from './queue.mjs';
import { assertMayStillRemove } from './removal-asker.mjs';
import { createRequestsService } from './requests.mjs';
import { createReviewService } from './review/autopilot.mjs';
import { createFollowupsService } from './review/followups.mjs';
import { createRunnersService } from './runners.mjs';
import { createSamplesService } from './samples.mjs';
import { createSecretsService } from './secrets.mjs';
import { createSettingsService } from './settings.mjs';
import { createSourceWritesService } from './source-writes.mjs';
import { createTasksService } from './tasks/index.mjs';
import { createTermsService, verifyDecisionTerms } from './terms.mjs';
import { createTokenConversionService } from './token-conversion.mjs';
import { createTokenGuardService } from './token-guard.mjs';
import { createTokensService } from './tokens.mjs';
import { createTransactor } from './transactor.mjs';
import { createTunnelSessions } from './tunnel-sessions.mjs';
import { createUsageWindowsService } from './usage-windows.mjs';
import { createUsageService } from './usage.mjs';
import { createWebChatService } from './web-chat.mjs';
import { createWebSessionsService } from './web-sessions.mjs';

/** @import { Store } from '#store/types.d.ts' */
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
 * What every service is built over: the store, whose first write of a request
 * checks its caller, and the transactor on it.
 *
 * @param {CreateServicesOptions} options - As `createServices` takes them
 * @returns {ServiceDeps} The services' dependencies
 */
const serviceDeps = options => {
  const { events, log, clock, secrets, nodeId } = options;
  const store = checkedWrites(options.store);
  const tx = createTransactor({ store, events, nodeId, clock });

  return { store, events, log, clock, secrets, nodeId, tx };
};

/**
 * Wires every service over one store, event bus and transactor.
 *
 * @param {CreateServicesOptions} options - The store, event bus, logger,
 * clock, master key, paths and node id, plus queue and approval tuning
 * @returns {Services} The services
 */
export const createServices = options => {
  const [{ clock, paths }, deps] = [options, serviceDeps(options)];
  const services = createWorkflowServices(deps, options, {
    /** @param {Parameters<ApprovalsDeps['verifyTerms']>} args - Receipt
     * @returns {Promise<boolean>} Whether it applies */
    verifyTerms: (...args) => verifyDecisionTerms(result, ...args),
    /** @param {Parameters<ApprovalsDeps['removeEntry']>[0]} approval - Confirmed removal
     * @returns {Promise<void>} */
    removeEntry: async approval => {
      const behind = await assertMayStillRemove(deps, result, approval);
      await applyRemoval({ services: result, clock }, approval, behind);
    },
  });
  const {
    secrets: secretsService,
    settings,
    projects,
    approvals,
    queue,
  } = services;
  const { audit, people } = services;
  const kv = createKvService(deps);

  /**
   * @param {Person} person - Current thread owner
   * @returns {ReturnType<typeof inboxOf>} The person's current inbox.
   */
  const inbox = person => inboxOf(result, person, clock.now(), Infinity);
  /** @type {Services} */
  const result = {
    ...services,
    ci: createCiService({ ...deps, settings, projects, queue }),
    tasks: createTasks(deps, services),
    jobComments: createJobComments(deps),
    jobs: createJobsService({ ...deps, paths }, { projects }),
    ...createConversations(deps, services, { paths, inbox }),
    privateText: createPrivateChatService({ ...deps, secretsService }),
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
    usage: createUsageService(deps),
    usageWindows: createUsageWindowsService(deps),
    ...createMeasurements(deps),
    nodes: createNodesService(deps),
    nodeCopies: createNodeCopiesService(deps),
    tunnelSessions: createTunnelSessions(deps),
    ...createTokenServices(deps),
    forwards: createForwardsService(deps),
    terms: createTermsService(deps, { kv, audit }),
    eventsLog: createEventsLogService(deps),
    logs: createLogsService(deps),
    webSessions: createWebSessionsService(deps, { people }),
    kv,
    pushDevices: createPushDevices(deps, kv),
    withNotificationLock: createNotificationLock(deps),
    leases: createLeasesService(deps),
    health: storeHealth(deps.store),
    backup: createBackupService({ ...deps, paths }),
  };
  return result;
};

/**
 * Wires the project, approval, queue and review services together.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @param {CreateServicesOptions} options - Paths and workflow tuning
 * @param {Pick<ApprovalsDeps,'verifyTerms'|'removeEntry'>} actions - Decisions needing the assembled services
 * @returns {Pick<Services, 'settings' | 'projects' | 'accounts' | 'issues' |
 * 'audit' | 'people' | 'groups' | 'secrets' | 'git' | 'approvals' | 'queue' |
 * 'followups' | 'reviews'>} The services that depend on one another.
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
  const { clock, log } = deps;
  const audit = createAuditService(deps);
  const people = withAccessFeed(deps, createPeopleService(deps));
  const provider =
    options.issueProvider ??
    forgeProviders({
      services: { git, secrets: secretsService, settings },
      clock,
      paths,
      log,
    });
  const issues = createIssuesService({ ...deps, ...services, audit, provider });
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
    groups: createGroupsService(deps, { people }),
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

/** Requests and the dashboard chat, which shows what its people write on theirs.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @param {ReturnType<typeof createWorkflowServices>} services - What requests use
 * @param {{ paths: CreateServicesOptions['paths'], inbox: Parameters<typeof createWebChatService>[0]['inbox'] }} chat - Paths and inbox
 * @returns {Pick<Services,'requests'|'webChat'>} The services */
const createConversations = (deps, services, { paths, inbox }) => {
  const { projects, settings, approvals, audit, people } = services;
  const webChat = createWebChatService({ ...deps, people, inbox });
  const requestDeps = { paths, projects, settings, approvals, audit, people };

  return {
    requests: createRequestsService({ ...deps, ...requestDeps, webChat }),
    webChat,
  };
};

/** The tasks people write down.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @param {ReturnType<typeof createWorkflowServices>} services - What they use
 * @returns {Services['tasks']} The service */
const createTasks = (deps, { projects, settings, issues, people, queue }) =>
  createTasksService({ ...deps, projects, settings, issues, people, queue });

/** Tokens, what watches their use, and the codes that become one.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @returns {Pick<Services,'tokens'|'tokenConversion'|'tokenGuard'|'joinCodes'>}
 * The services */
const createTokenServices = deps => ({
  tokens: createTokensService(deps),
  tokenConversion: createTokenConversionService(deps),
  tokenGuard: createTokenGuardService(deps),
  joinCodes: createJoinCodesService(deps),
});

/** What Vespiary measured, for charts and for what it learns.
 * @param {ServiceDeps} deps - Shared service dependencies
 * @returns {Pick<Services,'samples'|'checkHistory'>} The services */
const createMeasurements = deps => ({
  samples: createSamplesService(deps),
  checkHistory: {
    ...createCheckHistoryService(deps),
    ...bindOperations(deps, { overview, explain }),
  },
});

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

  /**
   * Whether the text of jobs and logs has an index.
   *
   * @returns {Promise<boolean>} False where a search reads all of it
   */
  searchIndex: () => hasSearchIndex(store),

  /**
   * The version of the database: of SQLite in this daemon, or of the server.
   *
   * @returns {Promise<string>} Such as `3.51.0` or `18.1`
   */
  version: async () => {
    const row = await store.get(
      store.driver === 'sqlite'
        ? 'SELECT sqlite_version() AS version'
        : "SELECT current_setting('server_version') AS version"
    );

    // A server adds the build of its distribution in brackets.
    return String(row?.version).split(' ')[0] ?? '';
  },

  /**
   * What the store's read cache holds and did.
   *
   * @returns {ReturnType<Store['cacheStats']>} Null where reads are not kept
   */
  cache: () => store.cacheStats(),
});
