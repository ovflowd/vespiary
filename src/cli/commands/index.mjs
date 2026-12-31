import { registerAccountCommands } from './accounts.mjs';
import { registerAlertCommands } from './alerts.mjs';
import { registerApprovalCommands } from './approvals.mjs';
import { registerAuthCommands } from './auth.mjs';
import { registerBackupCommand } from './backup.mjs';
import { registerBoardCommands } from './board.mjs';
import { registerCatalogCommands } from './catalog.mjs';
import { registerConfigCommands } from './config.mjs';
import { registerEventCommands } from './events.mjs';
import { registerFollowupCommands } from './followups.mjs';
import { registerGitCommands } from './git.mjs';
import { registerGroupCommands } from './groups.mjs';
import { registerInitCommand } from './init.mjs';
import { registerIntegrationCommands } from './integrations.mjs';
import { registerJanitorCommands } from './janitor.mjs';
import { registerJobCommands } from './jobs.mjs';
import { registerLogCommands } from './logs.mjs';
import { registerMcpCommands } from './mcp.mjs';
import { registerMemoryCommands } from './memory.mjs';
import { registerMessagingCommands } from './messaging.mjs';
import { registerModelCommands } from './models.mjs';
import { registerNodeRuntimeCommands } from './node-runtime.mjs';
import { registerNodeCommands } from './nodes.mjs';
import { registerOrchestratorCommands } from './orchestrator.mjs';
import { registerOrchestratorsCommands } from './orchestrators.mjs';
import { registerPeopleCommands } from './people.mjs';
import { registerProjectCommands } from './projects.mjs';
import { registerProviderCommands } from './providers.mjs';
import { registerQueueCommands } from './queue.mjs';
import { registerReferenceCommands } from './references.mjs';
import { registerReportCommands } from './reports.mjs';
import { registerRequestCommands } from './requests.mjs';
import { registerRunnerCommands } from './runners.mjs';
import { registerSecretCommands } from './secrets.mjs';
import { registerSecurityCommands } from './security.mjs';
import { registerSignerCommands } from './signer.mjs';
import { registerStoreCommands } from './store.mjs';
import { registerSwarmCommands } from './swarm.mjs';
import { registerSystemCommands } from './system.mjs';
import { registerTaskCommands } from './tasks.mjs';
import { registerTokenCommands } from './tokens.mjs';
import { registerUpdatesCommands } from './updates.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

/** Every command group, in the order `--help` lists them. */
const COMMAND_GROUPS = [
  registerInitCommand,
  registerSystemCommands,
  registerBackupCommand,
  registerStoreCommands,
  registerConfigCommands,
  registerOrchestratorCommands,
  registerOrchestratorsCommands,
  registerSwarmCommands,
  registerQueueCommands,
  registerJobCommands,
  registerTaskCommands,
  registerFollowupCommands,
  registerReferenceCommands,
  registerRequestCommands,
  registerApprovalCommands,
  registerAlertCommands,
  registerBoardCommands,
  registerMemoryCommands,
  registerIntegrationCommands,
  registerAccountCommands,
  registerProjectCommands,
  registerGitCommands,
  registerPeopleCommands,
  registerGroupCommands,
  registerMessagingCommands,
  registerNodeCommands,
  registerNodeRuntimeCommands,
  registerRunnerCommands,
  registerProviderCommands,
  registerModelCommands,
  registerTokenCommands,
  registerAuthCommands,
  registerSecretCommands,
  registerCatalogCommands,
  registerReportCommands,
  registerEventCommands,
  registerLogCommands,
  registerSecurityCommands,
  registerSignerCommands,
  registerJanitorCommands,
  registerUpdatesCommands,
  registerMcpCommands,
];

/**
 * Registers every command on the root command.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerCommands = (io, program) => {
  for (const register of COMMAND_GROUPS) {
    register(io, program);
  }
};
