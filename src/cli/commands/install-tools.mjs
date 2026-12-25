import { delimiter, dirname } from 'node:path';

import {
  installRelease,
  parseToolList,
  planToolInstall,
  TOOL_NAMES,
  toolDownloadText,
} from '#providers/tool-installers.mjs';

import { examples, list } from '../arguments.mjs';
import { bind } from '../context.mjs';
import { CliExit } from '../prompts.mjs';
import {
  runRuntimeInstall,
  runtimeStepCommand,
} from '../runtime-installers.mjs';
import { which } from '../system.mjs';

/** @import { Command } from 'commander' */
/** @import { RuntimeStep, RuntimeStepResult } from '../runtime-types.d.ts' */
/** @import { ToolDownload } from '#providers/tool-installers.mjs' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * A progress callback announcing each install.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {(step: RuntimeStep) => void} The callback
 */
const announce = ctx => step =>
  ctx.out.info(`install: ${runtimeStepCommand(step)}`);

/**
 * Downloads each release archive in turn.
 *
 * @param {CommandContext} ctx - The command context
 * @param {ToolDownload[]} downloads - The downloads
 * @returns {Promise<Awaited<ReturnType<typeof installRelease>>[]>} One
 * outcome each
 */
const runDownloads = async (ctx, downloads) => {
  const outcomes = [];
  for (const download of downloads) {
    ctx.out.info(`install: ${toolDownloadText(download)}`);
    const outcome = await installRelease(download);
    outcomes.push(outcome);
  }

  return outcomes;
};

/**
 * Reports each install, warns about a bin directory off PATH, and says what
 * comes next.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ present: string[], results: RuntimeStepResult[], installed: Awaited<ReturnType<typeof installRelease>>[] }}
 * data - The tools already there and the outcomes
 * @param {boolean} failed - Whether an install failed
 * @returns {void}
 */
const report = (ctx, data, failed) => {
  const pathDirs = (ctx.io.env.PATH ?? '').split(delimiter);
  const offPath = [
    ...new Set(
      data.installed
        .filter(item => item.ok && item.path)
        .map(item => dirname(String(item.path)))
        .filter(dir => !pathDirs.includes(dir))
    ),
  ];

  ctx.out.result(data, shown => {
    for (const name of shown.present) {
      ctx.out.success(`${name} is already installed`);
    }

    for (const result of shown.results) {
      if (result.ok) {
        ctx.out.success(runtimeStepCommand(result.step));
      } else {
        ctx.out.error(`${runtimeStepCommand(result.step)}: ${result.error}`);
      }
    }

    for (const item of shown.installed) {
      if (item.ok) {
        ctx.out.success(`${item.tool} at ${item.path}`);
      } else {
        ctx.out.error(`${item.tool}: ${item.error}`);
      }
    }

    for (const dir of offPath) {
      ctx.out.warn(
        `${dir} is not on your PATH; add it (the systemd unit already includes ~/.local/bin)`
      );
    }

    if (!failed) {
      ctx.out.line(
        '  next: vespiary git accounts add <label> --type github --cli-login'
      );
    }
  });
};

/**
 * Installs gh and glab, which git accounts sign in with, or prints the plan.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string[]} names - The tools asked for
 * @returns {Promise<void>}
 */
const installTools = async (ctx, names) => {
  const tools = parseToolList(names);
  const host = {
    platform: process.platform,
    arch: process.arch,
    env: ctx.io.env,
    which,
  };
  const { steps, downloads, present } = await planToolInstall(tools, host);

  if (ctx.opts.print) {
    ctx.out.result({ steps, downloads, present }, data => {
      for (const step of data.steps) {
        ctx.out.line(runtimeStepCommand(step));
      }

      for (const download of data.downloads) {
        ctx.out.line(toolDownloadText(download));
      }
    });

    return;
  }

  const results = await runRuntimeInstall(steps, {
    env: ctx.io.env,
    onStep: announce(ctx),
  });
  const installed = await runDownloads(ctx, downloads);
  const failed =
    results.some(result => !result.ok) || installed.some(item => !item.ok);
  report(ctx, { present, results, installed }, failed);

  if (failed) {
    throw new CliExit(1);
  }
};

/**
 * Registers `vespiary install tools`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} install - The `install` command
 * @returns {void}
 */
export const registerInstallTools = (io, install) => {
  const command = install
    .command('tools')
    .argument('<tools>', `comma-separated: ${TOOL_NAMES.join(',')}`, list)
    .option('--print', 'only print what would run')
    .option('--json', 'print JSON')
    .description(
      "install gh and glab, which git accounts can sign in with (Homebrew, winget, or the vendor's release in ~/.local/bin)"
    );

  examples(command, [
    'vespiary install tools gh,glab',
    'vespiary install tools glab --print',
  ]);
  bind(io, command, installTools);
};
