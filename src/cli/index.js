import { Command, CommanderError } from "commander";

import { isVespiaryError } from "../core/errors.js";
import { VERSION } from "../core/version.js";
import {
  registerAccountCommands,
  registerAuthCommands,
  registerNodeCommands,
  registerPeopleCommands,
  registerProjectCommands,
  registerReportCommands,
  registerSecretCommands,
  registerTokenCommands,
} from "./commands/admin.js";
import { registerConfigCommands } from "./commands/config.js";
import { registerInitCommand } from "./commands/init.js";
import {
  registerJanitorCommands,
  registerMcpCommands,
  registerNodeRuntimeCommands,
  registerProviderCommands,
  registerSecurityCommands,
  registerSignerCommands,
} from "./commands/ops.js";
import { registerMessagingCommands, registerOrchestratorCommands, registerSwarmCommands } from "./commands/runtime.js";
import { registerSystemCommands } from "./commands/system.js";
import {
  registerApprovalCommands,
  registerBoardCommands,
  registerEventCommands,
  registerJobCommands,
  registerQueueCommands,
  registerRequestCommands,
} from "./commands/work.js";
import { createOutput, processIo } from "./io.js";
import { CliExit } from "./prompts.js";

/** @import { Io } from './io.js' */

/**
 * The whole command tree, writing through `io` and throwing instead of exiting.
 * @param {Io} io
 */
export function buildProgram(io) {
  const program = new Command();
  program
    .name("vespiary")
    .description("Self-hosted orchestrator for a swarm of coding agents")
    .version(VERSION, "-V, --version")
    .enablePositionalOptions()
    .showHelpAfterError("(add --help for usage)")
    .configureOutput({
      writeOut: (text) => io.stdout.write(text),
      writeErr: (text) => io.stderr.write(text),
    })
    .exitOverride();

  registerInitCommand(io, program);
  registerSystemCommands(io, program);
  registerConfigCommands(io, program);
  registerOrchestratorCommands(io, program);
  registerSwarmCommands(io, program);
  registerQueueCommands(io, program);
  registerJobCommands(io, program);
  registerRequestCommands(io, program);
  registerApprovalCommands(io, program);
  registerBoardCommands(io, program);
  registerAccountCommands(io, program);
  registerProjectCommands(io, program);
  registerPeopleCommands(io, program);
  registerMessagingCommands(io, program);
  registerNodeCommands(io, program);
  registerNodeRuntimeCommands(io, program);
  registerProviderCommands(io, program);
  registerTokenCommands(io, program);
  registerAuthCommands(io, program);
  registerSecretCommands(io, program);
  registerReportCommands(io, program);
  registerEventCommands(io, program);
  registerSecurityCommands(io, program);
  registerSignerCommands(io, program);
  registerJanitorCommands(io, program);
  registerMcpCommands(io, program);
  return program;
}

/**
 * Runs one invocation and returns its exit code. Errors are printed (as JSON with `--json`), never thrown.
 * @param {string[]} args   arguments after the program name
 * @param {Io} [io]
 * @returns {Promise<number>}
 */
export async function main(args, io = processIo()) {
  const program = buildProgram(io);
  const json = args.includes("--json");
  const out = createOutput(io, { json });
  try {
    await program.parseAsync(args, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof CliExit) {
      if (error.message) out.error(error.message);
      return error.exitCode;
    }
    if (json) {
      const body = isVespiaryError(error)
        ? error.toJSON()
        : { code: "E_INTERNAL", message: /** @type {Error} */ (error).message ?? String(error) };
      io.stderr.write(`${JSON.stringify({ error: body })}\n`);
    } else {
      const message = /** @type {Error} */ (error).message ?? String(error);
      out.error(message);
      if (isVespiaryError(error) && Array.isArray(error.details)) {
        for (const detail of error.details) {
          // Errors built from zod issues already carry them, prettified, in the message.
          if (!detail?.message || message.includes(detail.message)) continue;
          const path = Array.isArray(detail.path) ? detail.path.join(".") : "";
          io.stderr.write(`  ${path ? `${path}: ` : ""}${detail.message}\n`);
        }
      }
    }
    return 1;
  }
}

/**
 * `bin/vespiary.js` entry: full process.argv.
 * @param {string[]} argv
 */
export async function run(argv) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
      // The reader went away (`vespiary jobs ls | head`): the output simply ends there.
      if (error.code === "EPIPE") process.exit(0);
      throw error;
    });
  }
  const code = await main(argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
