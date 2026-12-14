import { pingStore } from "../store/index.js";
import { createAccountsService } from "./accounts.js";
import { createApprovalsService } from "./approvals.js";
import { createAuditService } from "./audit.js";
import { createBoardService } from "./board.js";
import { createEventsLogService } from "./events-log.js";
import { createJobsService } from "./jobs.js";
import { createKvService } from "./kv.js";
import { createLeasesService } from "./leases.js";
import { createNodesService } from "./nodes.js";
import { createPeopleService } from "./people.js";
import { createProjectsService } from "./projects.js";
import { createQueueService } from "./queue.js";
import { createRequestsService } from "./requests.js";
import { createSamplesService } from "./samples.js";
import { createSecretsService } from "./secrets.js";
import { createSettingsService } from "./settings.js";
import { createTransactor } from "./shared.js";
import { createTokensService } from "./tokens.js";
import { createUsageService } from "./usage.js";
import { createWebSessionsService } from "./web-sessions.js";

/**
 * @typedef {object} Services
 * @property {import('./settings.js').SettingsService} settings
 * @property {import('./secrets.js').SecretsService} secrets
 * @property {import('./accounts.js').AccountsService} accounts
 * @property {import('./projects.js').ProjectsService} projects
 * @property {import('./queue.js').QueueService} queue
 * @property {import('./jobs.js').JobsService} jobs
 * @property {import('./requests.js').RequestsService} requests
 * @property {import('./board.js').BoardService} board
 * @property {import('./people.js').PeopleService} people
 * @property {import('./approvals.js').ApprovalsService} approvals
 * @property {import('./usage.js').UsageService} usage
 * @property {import('./samples.js').SamplesService} samples
 * @property {import('./nodes.js').NodesService} nodes
 * @property {import('./tokens.js').TokensService} tokens
 * @property {import('./audit.js').AuditService} audit
 * @property {import('./events-log.js').EventsLogService} eventsLog
 * @property {import('./web-sessions.js').WebSessionsService} webSessions
 * @property {import('./kv.js').KvService} kv
 * @property {import('./leases.js').LeasesService} leases
 * @property {{ ping: () => Promise<void> }} health
 */

/**
 * @typedef {object} CreateServicesOptions
 * @property {import('../store/types.js').Store} store
 * @property {import('../core/events.js').EventBus} events
 * @property {import('pino').Logger} log
 * @property {import('../core/clock.js').Clock} clock
 * @property {import('../core/secrets.js').Secrets} secrets
 * @property {import('../core/paths.js').Paths} paths
 * @property {string} nodeId
 * @property {import('./queue.js').QueueOptions} [queue]
 * @property {{ pollMs?: number }} [approvals]
 */

/**
 * @param {CreateServicesOptions} options
 * @returns {Services}
 */
export function createServices(options) {
  const { store, events, log, clock, secrets, paths, nodeId } = options;
  const tx = createTransactor({ store, events, nodeId, clock });
  const deps = { store, events, log, clock, secrets, nodeId, tx };

  const secretsService = createSecretsService(deps);
  const settings = createSettingsService(deps, { secrets: secretsService });
  const projects = createProjectsService(deps);
  return {
    settings,
    secrets: secretsService,
    accounts: createAccountsService(deps, { secrets: secretsService }),
    projects,
    queue: createQueueService(deps, { settings, projects }, options.queue),
    jobs: createJobsService({ ...deps, paths }, { projects }),
    requests: createRequestsService(deps),
    board: createBoardService(deps),
    people: createPeopleService(deps),
    approvals: createApprovalsService(deps, { settings }, options.approvals),
    usage: createUsageService(deps),
    samples: createSamplesService(deps),
    nodes: createNodesService(deps),
    tokens: createTokensService(deps),
    audit: createAuditService(deps),
    eventsLog: createEventsLogService(deps),
    webSessions: createWebSessionsService(deps),
    kv: createKvService(deps),
    leases: createLeasesService(deps),
    health: {
      async ping() {
        await pingStore(store);
      },
    },
  };
}
