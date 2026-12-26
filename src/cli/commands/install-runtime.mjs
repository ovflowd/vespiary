import { choice, examples } from '../arguments.mjs';
import { bind } from '../context.mjs';
import { CliExit } from '../prompts.mjs';
import {
  planRuntimeInstall,
  runRuntimeInstall,
  runtimeBinDir,
  runtimeNextSteps,
  runtimeStepCommand,
  RUNTIME_NAMES,
  toolBinDir,
} from '../runtime-installers.mjs';
import { which } from '../system.mjs';
import { installTerms } from '../terms.mjs';
/** @import { Command } from 'commander' */
/** @import { RuntimeStep, RuntimeStepResult } from '../runtime-types.d.ts' */
/**
 * @import { CommandContext, Io, Output } from '../types.d.ts'
 */

/**
 * A progress callback announcing each runtime step.
 *
 * @param {Output} out - The output
 * @returns {(step: RuntimeStep) => void} The callback
 */
export const announceRuntimeStep = out => step =>
  out.info(`${step.kind}: ${runtimeStepCommand(step)}`);

/**
 * Prints each attempted runtime install step and its outcome.
 *
 * @param {Output} out - The CLI output
 * @param {RuntimeStepResult[]} results - Attempted steps in execution order
 */
export const printRuntimeResults = (out, results) => {
  for (const result of results) {
    if (result.ok) {
      out.success(runtimeStepCommand(result.step));
    } else {
      out.error(`${runtimeStepCommand(result.step)}: ${result.error}`);
    }
  }
};

/**
 * Installs a local model runtime and pulls a model, or prints the plan.
 *
 * @param {CommandContext} ctx - The command context
 * @param {'ollama' | 'mlx'} runtime - The runtime
 * @returns {Promise<void>}
 */
export const installRuntime = async (ctx, runtime) => {
  const model = ctx.opts.model ?? null;
  const host = {
    platform: process.platform,
    arch: process.arch,
    env: ctx.io.env,
    which,
    binDir: toolBinDir,
  };
  const steps = await planRuntimeInstall(
    { runtime, model, skipInstall: !ctx.opts.install },
    host
  );
  const binDir = await runtimeBinDir(runtime, host);
  const next = runtimeNextSteps(runtime, model, binDir);

  if (ctx.opts.print) {
    ctx.out.result({ steps, next }, data => {
      for (const step of data.steps) {
        ctx.out.line(runtimeStepCommand(step));
      }
    });

    return;
  }

  await installTerms(ctx, runtime);
  const results = await runRuntimeInstall(steps, {
    env: ctx.io.env,
    onStep: announceRuntimeStep(ctx.out),
  });
  const failed = results.find(result => !result.ok);

  ctx.out.result({ runtime, results, next }, data => {
    printRuntimeResults(ctx.out, data.results);

    if (!failed) {
      for (const line of data.next) {
        ctx.out.line(`  next: ${line}`);
      }
    }
  });

  if (failed) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary install runtime`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallRuntime = (io, install) => {
  const command = install
    .command('runtime')
    .option('--home <dir>', 'data directory of the target daemon')
    .option('--accept-terms', 'accept service terms and usage policies')
    .argument(
      '<runtime>',
      RUNTIME_NAMES.join('|'),
      choice([...RUNTIME_NAMES], 'runtime')
    )
    .option('--model <name>', 'pull this model after installing')
    .option('--no-install', 'only pull the model; the runtime is installed')
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description(
      'install a local model runtime (Ollama, or MLX on Apple silicon) and pull a model'
    );

  examples(command, [
    'vespiary install runtime ollama --model qwen3-coder:30b',
    'vespiary install runtime mlx --model mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit',
    'vespiary install runtime ollama --no-install --model gpt-oss:20b',
  ]);
  bind(io, command, installRuntime);
};
