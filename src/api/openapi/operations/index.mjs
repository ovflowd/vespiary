import { ACCESS_OPERATIONS } from './access.mjs';
import { BACKUP_OPERATIONS } from './backups.mjs';
import { CATALOG_OPERATIONS } from './catalog.mjs';
import { CHAT_OPERATIONS } from './chat.mjs';
import { CLUSTER_OPERATIONS } from './cluster.mjs';
import { CONFIG_OPERATIONS } from './config.mjs';
import { FOLLOWUP_OPERATIONS } from './followups.mjs';
import { GIT_HOST_OPERATIONS } from './git-hosts.mjs';
import { GIT_OPERATIONS } from './git.mjs';
import { GROUP_OPERATIONS } from './groups.mjs';
import { INTEGRATION_OPERATIONS } from './integrations.mjs';
import { JOB_OPERATIONS } from './jobs.mjs';
import { MCP_OPERATIONS } from './mcp.mjs';
import { NODE_OPERATIONS } from './nodes.mjs';
import { ORCHESTRATOR_OPERATIONS } from './orchestrators.mjs';
import { OWN_GIT_OPERATIONS } from './own-git.mjs';
import { PROVIDER_OPERATIONS } from './providers.mjs';
import { QUEUE_OPERATIONS } from './queue.mjs';
import { REFERENCE_OPERATIONS } from './references.mjs';
import { REQUEST_OPERATIONS } from './requests.mjs';
import { ROOT_OPERATIONS } from './root.mjs';
import { RUNNER_OPERATIONS } from './runners.mjs';
import { SOURCE_OPERATIONS } from './sources.mjs';
import { STATUS_OPERATIONS } from './status.mjs';
import { TASK_GOAL_OPERATIONS } from './task-goals.mjs';
import { TASK_OPERATIONS } from './tasks.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * Every route the daemon registers, with what the reference says of it. A
 * new route needs an entry here: the tests in `../__tests__` fail until it
 * has one, and until `docs/api/openapi.json` is generated again.
 *
 * @type {Operation[]}
 */
export const OPERATIONS = [
  ...STATUS_OPERATIONS,
  ...BACKUP_OPERATIONS,
  ...QUEUE_OPERATIONS,
  ...REFERENCE_OPERATIONS,
  ...JOB_OPERATIONS,
  ...TASK_OPERATIONS,
  ...TASK_GOAL_OPERATIONS,
  ...FOLLOWUP_OPERATIONS,
  ...REQUEST_OPERATIONS,
  ...CONFIG_OPERATIONS,
  ...GROUP_OPERATIONS,
  ...CATALOG_OPERATIONS,
  ...SOURCE_OPERATIONS,
  ...PROVIDER_OPERATIONS,
  ...ORCHESTRATOR_OPERATIONS,
  ...CHAT_OPERATIONS,
  ...INTEGRATION_OPERATIONS,
  ...GIT_OPERATIONS,
  ...GIT_HOST_OPERATIONS,
  ...NODE_OPERATIONS,
  ...CLUSTER_OPERATIONS,
  ...RUNNER_OPERATIONS,
  ...ACCESS_OPERATIONS,
  ...OWN_GIT_OPERATIONS,
  ...ROOT_OPERATIONS,
  ...MCP_OPERATIONS,
];
