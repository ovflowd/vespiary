import { choice } from '../arguments.mjs';
import { completionScript } from '../completion.mjs';
import { SHELLS } from '../constants.mjs';
import { bind } from '../context.mjs';
import { registerInstallAgents } from './install-agents.mjs';
import { registerInstallGpu } from './install-gpu.mjs';
import { registerInstallRunners } from './install-runners.mjs';
import { registerInstallSystemUpdates } from './install-system-updates.mjs';
import { registerInstallTools } from './install-tools.mjs';
export {
  printInstalls,
  installAgents,
  registerInstallAgents,
} from './install-agents.mjs';
import { registerInstallRuntime } from './install-runtime.mjs';
export {
  announceRuntimeStep,
  installRuntime,
  registerInstallRuntime,
} from './install-runtime.mjs';
import { registerInstallService } from './install-service.mjs';
export {
  printService,
  assertLoginUser,
  installUnit,
  registerInstallService,
} from './install-service.mjs';
/** @import { Command } from 'commander' */
/**
 * @import { Io } from '../types.d.ts'
 */

/**
 * Registers `vespiary install` and its subcommands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerInstallCommands = (io, program) => {
  const install = program
    .command('install')
    .description(
      'install agent CLIs, a local model runtime, gh and glab, a systemd service, GPU access, remote runners, the system update helper or shell completion'
    );

  registerInstallAgents(io, install);
  registerInstallRuntime(io, install);
  registerInstallTools(io, install);
  registerInstallService(io, install);
  registerInstallGpu(io, install);
  registerInstallRunners(io, install);
  registerInstallSystemUpdates(io, install);

  const completion = install
    .command('completion')
    .argument('<shell>', SHELLS.join('|'), choice(SHELLS, 'shell'))
    .description('print a shell completion script');

  bind(io, completion, async (ctx, shell) => {
    ctx.io.stdout.write(completionScript(program, shell));
  });
};
