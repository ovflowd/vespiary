import { invalid } from '#core/errors.mjs';
import { resolveHome } from '#core/paths.mjs';

import { bind, optionPath } from '../context.mjs';
import { CliExit } from '../prompts.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

/**
 * Ends the command with an entry point's exit code.
 *
 * @param {unknown} code - The exit code the entry point returned
 * @returns {void}
 */
const exitWith = code => {
  if (typeof code === 'number' && code !== 0) {
    throw new CliExit(code);
  }
};

/**
 * Runs one job's agent process, or serves a launch request from the
 * vespiary-agent@ socket unit.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const execWrapper = async ctx => {
  const home = optionPath(ctx, 'home') ?? resolveHome(ctx.io.env);

  if (ctx.opts.socket) {
    const { serveAgentRequest } = await import('#executor/isolation.mjs');
    const code = await serveAgentRequest({ home });

    exitWith(code);

    return;
  }

  if (!ctx.opts.job) {
    throw invalid('exec-wrapper needs --job or --socket');
  }

  const { runExecWrapper } = await import('#executor/wrapper.mjs');
  const code = await runExecWrapper({
    jobId: ctx.opts.job,
    home,
    env: ctx.io.env,
  });

  exitWith(code);
};

/**
 * Registers the Claude Code PreToolUse hook entry point.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerGate = (io, program) => {
  const command = program
    .command('gate', { hidden: true })
    .option(
      '--scope <scope>',
      'who is calling, recorded in the audit log: orchestrator or job',
      'orchestrator'
    )
    .option('--config <file>', 'gate config written by the daemon')
    .description('Claude Code PreToolUse hook (reads the hook JSON on stdin)');

  bind(io, command, async ctx => {
    const { runGate } = await import('#security/gate.mjs');
    const code = await runGate({
      scope: ctx.opts.scope,
      configFile: optionPath(ctx, 'config'),
      stdin: ctx.io.stdin,
      stdout: ctx.io.stdout,
      env: ctx.io.env,
    });

    exitWith(code);
  });
};

/**
 * Leaves argument parsing to the signing program receiving the original flags.
 *
 * @param {Command} command - The hidden signing command
 */
const signingArguments = command => {
  command
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .passThroughOptions()
    .argument('[args...]');
};

/**
 * Registers the git signing shim, which passes every argument through.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerSign = (io, program) => {
  const sign = program
    .command('sign', { hidden: true })
    .description(
      'gpg.ssh.program shim: forwards a signing request to the signer'
    );

  signingArguments(sign);

  sign.action(async args => {
    const { runSign } = await import('#security/signer.mjs');
    const code = await runSign({
      args: args ?? [],
      env: io.env,
      stderr: io.stderr,
    });

    exitWith(code);
  });
};

/**
 * Registers the signing shim of profiles whose key Vespiary holds: git runs it
 * as `gpg.ssh.program` or `gpg.program`, with every argument passed through.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerGitSign = (io, program) => {
  const command = program
    .command('git-sign', { hidden: true })
    .description(
      "git's signing program for jobs: asks the daemon to sign with the job's token"
    );

  signingArguments(command);

  command.action(async args => {
    const { runGitSign } = await import('#git/sign-client.mjs');
    const code = await runGitSign({
      args: args ?? [],
      env: io.env,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    exitWith(code);
  });
};

/**
 * Registers the bridge that stands in for `claude -p` in a job that runs
 * through the ACP adapter.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
const registerAcpRun = (io, program) => {
  const command = program
    .command('acp-run', { hidden: true })
    .option('--start-timeout <ms>', 'how long a session may take', Number)
    .passThroughOptions()
    .allowUnknownOption()
    .argument('<adapter>')
    .argument('<command>')
    .argument('[args...]')
    .description("runs a job's Claude Code turn through the ACP adapter");

  command.action(async (adapter, cli, args, options) => {
    const { runBridge } = await import('#providers/acp/bridge.mjs');
    const code = await runBridge({
      adapter,
      command: cli,
      args,
      env: io.env,
      startTimeoutMs: options.startTimeout,
    });

    exitWith(code);
  });
};

/**
 * Registers entry points for hooks and launchers, hidden from help. Their
 * modules load lazily so ordinary commands start fast.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerInternalCommands = (io, program) => {
  registerGate(io, program);

  const execWrapperCommand = program
    .command('exec-wrapper', { hidden: true })
    .option('--job <id>', 'job id')
    .option(
      '--socket',
      'read the launch request from the connection on stdin (vespiary-agent@.service)'
    )
    .option('--home <dir>', 'data directory (default: $VESPIARY_HOME)')
    .description("runs one job's agent process, detached from the daemon");

  bind(io, execWrapperCommand, execWrapper);
  registerSign(io, program);
  registerGitSign(io, program);
  registerAcpRun(io, program);
};
