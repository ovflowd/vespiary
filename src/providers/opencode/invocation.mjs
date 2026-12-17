import { opencodeConfig } from './config.mjs';
import { OPENCODE_CONFIG_ENV, OPENCODE_FLAGS } from './constants.mjs';
import { opencodeAccountEnv } from './credentials.mjs';
import { isOpencodeV1 } from './models.mjs';

/**
 * @import {
 *   BuildOptions,
 *   Invocation,
 *   InvocationBuilder,
 *   OpencodePreset,
 *   OpencodeRun,
 *   RunKind,
 * } from '../types.d.ts'
 */

/**
 * v2 runs standalone, so the run's own env applies, and with tools allowed.
 *
 * @param {boolean} v1 - Whether the detected OpenCode is v1
 * @returns {string[]} The flags, none for v1
 */
const standaloneFlags = v1 =>
  v1 ? [] : [OPENCODE_FLAGS.standalone, OPENCODE_FLAGS.auto];

/**
 * Arguments of the TUI.
 *
 * @param {BuildOptions} opts - The orchestrator's build options
 * @param {boolean} v1 - Whether the detected OpenCode is v1
 * @returns {string[]} The TUI arguments
 */
const interactiveArgs = (opts, v1) => [
  ...standaloneFlags(v1),
  ...(opts.resume ? [OPENCODE_FLAGS.continue] : []),
  ...(opts.initialPrompt ? [OPENCODE_FLAGS.prompt, opts.initialPrompt] : []),
];

/**
 * Arguments of `opencode run`, resuming a session for a headless turn.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {OpencodeRun} run - The run's kind and model
 * @param {boolean} v1 - Whether the detected OpenCode is v1
 * @returns {string[]} The `run` arguments
 */
const runArgs = (opts, run, v1) => [
  OPENCODE_FLAGS.run,
  OPENCODE_FLAGS.format,
  OPENCODE_FLAGS.json,
  ...standaloneFlags(v1),
  ...(run.model ? [OPENCODE_FLAGS.model, run.model] : []),
  ...(run.kind === 'headless' && opts.sessionId
    ? [OPENCODE_FLAGS.session, opts.sessionId]
    : []),
];

/**
 * An OpenCode invocation, for OpenCode itself and the providers that run on
 * it. MCP, model and (v1) permissions go in the inline config variable.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {OpencodeRun} run - Command, model, parser, extra args and env of the
 * run
 * @returns {Invocation} The invocation
 */
export const buildOpencodeInvocation = (opts, run) => {
  const version = opts.detected?.version;
  const v1 = isOpencodeV1(version);
  const interactive = run.kind === 'interactive';
  const args = interactive ? interactiveArgs(opts, v1) : runArgs(opts, run, v1);
  if (opts.mode === 'ro') {
    args.push(OPENCODE_FLAGS.agent, OPENCODE_FLAGS.readOnlyAgent);
  }

  args.push(...run.extraArgs);
  const config = {
    ...opencodeConfig({
      version,
      model: run.model,
      mcp: opts.mcp,
      mode: opts.mode,
    }),
    ...run.config,
  };

  return {
    command: run.command,
    args,
    env: {
      ...run.env,
      ...opencodeAccountEnv(opts.account, run.model),
      [OPENCODE_CONFIG_ENV]: JSON.stringify(config),
    },
    stdin: interactive ? 'ignore' : 'prompt',
    files: [],
    parser: run.parser,
  };
};

/**
 * A run of a provider that has no CLI of its own here and goes through
 * OpenCode: OpenCode's command, extra args and env, then the provider's own.
 *
 * @param {BuildOptions} opts - The run's build options
 * @param {OpencodePreset} preset - Run kind, OpenCode model id and parser
 * @returns {Invocation} The invocation
 */
export const buildOpencodePresetInvocation = (opts, preset) => {
  const opencode = opts.allProviders?.opencode ?? {};

  return buildOpencodeInvocation(opts, {
    ...preset,
    command: opencode.command ?? 'opencode',
    extraArgs: [...(opencode.extraArgs ?? []), ...opts.settings.extraArgs],
    env: { ...opencode.env, ...opts.settings.env },
  });
};

/**
 * An invocation builder of OpenCode itself for one run kind.
 *
 * @param {RunKind} kind - The kind of run the builder makes
 * @returns {InvocationBuilder} The builder
 */
export const opencodeBuilder = kind => opts =>
  buildOpencodeInvocation(opts, {
    kind,
    command: opts.settings.command,
    model: opts.model ?? null,
    parser: 'opencode',
    extraArgs: opts.settings.extraArgs,
    env: opts.settings.env,
  });
