import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { writeJsonAtomic } from '#core/fs.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';

import { emptyPrompt } from './pane.mjs';
import { resumePromptFor } from './resume.mjs';
import { startCursor, transcriptDir } from './transcripts.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Invocation, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Prepared, Tmux, TranscriptCursor } from './types.d.ts' */

/**
 * How a provider's last session on this node was started.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {string} provider - The provider
 * @returns {Promise<any>} The record, undefined before its first start
 */
export const lastStart = (runtime, provider) =>
  runtime.kvGet(`started:${runtime.nodeId}:${provider}`);

/**
 * Records the session that now runs in the pane.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {string} provider - Its provider
 * @param {Record<string, unknown>} start - How it was started
 * @returns {Promise<void>}
 */
export const saveStart = async (runtime, provider, start) => {
  await runtime.kvSet(`started:${runtime.nodeId}:${provider}`, start);
  await runtime.kvSet(`pane:${runtime.nodeId}`, provider);
};

/**
 * What runs in a pane this daemon did not start. A saved change waits for a
 * restart, so that can be another provider than the settings name.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @returns {Promise<{ settings: Settings['orchestrator'], started: any }>} The
 * settings with its provider, and how it was started
 */
export const paneStart = async runtime => {
  const active = await runtime.activeSettings();
  const pane = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const provider = pane ?? active.provider;
  const started = await lastStart(runtime, provider);

  return { settings: { ...active, provider }, started };
};

/**
 * Why a session that exited right after it started failed: its exit status and
 * the last lines it printed, which tmux keeps (remain-on-exit) until the
 * controller has read them.
 *
 * @param {number | null} exitStatus - The program's exit status
 * @param {string} text - What the pane showed when it exited
 * @returns {string} The error
 */
export const describeQuickExit = (exitStatus, text) => {
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('Pane is dead'));
  const status = exitStatus === null ? '' : ` with status ${exitStatus}`;
  const output = lines.slice(-3).join(' | ').slice(-400);

  return `the session exited right after it started${status}${output ? `: ${output}` : ''}`;
};

/**
 * Builds the CLI's invocation with the resume prompt and writes the files it
 * needs.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {Prepared} prepared - The prepared session
 * @param {{ reason: string, continued: boolean, requests?:import('./types.d.ts').PendingWork['requests'] }} start - Why it starts, and
 * whether it continues the last conversation
 * @returns {Promise<Invocation>} The invocation
 */
export const buildInteractiveInvocation = async (
  runtime,
  { adapter, build },
  { reason, continued, requests }
) => {
  const prompt = await resumePromptFor(runtime, {
    reason,
    continued,
    requests,
  });
  const invocation = adapter.buildInteractive({
    ...build,
    initialPrompt: prompt,
    resume: continued,
  });
  await writeInvocationFiles(invocation.files);

  return invocation;
};

/**
 * Lets the adapter record first-run answers for the orchestrator's directory.
 * A failure only costs a setup screen, which the guard reports, so it is
 * logged and the session starts anyway.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {ProviderAdapter} adapter - The provider's adapter
 * @param {Record<string, string>} env - The session's environment
 * @returns {Promise<void>}
 */
const seedSession = async (runtime, adapter, env) => {
  if (!adapter.seedInteractive) {
    return;
  }

  const { paths } = runtime.ctx;
  try {
    await adapter.seedInteractive({
      cwd: paths.orchestrator,
      env,
      vespiaryHome: paths.home,
    });
  } catch (error) {
    runtime.log.warn(
      { err: error, provider: adapter.id },
      "could not pre-seed the CLI's first-run answers"
    );
  }
};

/**
 * Starts the tmux session through the launcher, which reads the environment
 * from a private file, so it never shows in a command line or the tmux server's
 * environment.
 *
 * @param {object} target - Where the session runs
 * @param {OrchestratorRuntime} target.runtime - The shared runtime
 * @param {Tmux} target.tmux - The tmux session
 * @param {[string, string]} target.launcher - The Node.js binary and the
 * launcher script
 * @param {Prepared} prepared - The prepared session
 * @param {Invocation} invocation - The CLI's invocation
 * @returns {Promise<TranscriptCursor | null>} Where usage counting starts, when
 * the provider's transcripts are read
 */
export const startTmuxSession = async (
  { runtime, tmux, launcher },
  { adapter, envFor, settings },
  invocation
) => {
  const { paths } = runtime.ctx;
  const env = envFor(invocation);
  await seedSession(runtime, adapter, env);
  const envFile = join(
    paths.run,
    `orchestrator-${randomBytes(8).toString('hex')}.env.json`
  );
  await writeJsonAtomic(envFile, env, { mode: 0o600 });
  const dir = transcriptDir(adapter.id, env, runtime.dir);
  let cursor = null;
  if (dir) {
    cursor = await startCursor(dir);
  }

  await tmux.newSession({
    width: settings.console.defaultSize.columns,
    height: settings.console.defaultSize.rows,
    cwd: runtime.dir,
    argv: [...launcher, envFile, invocation.command, ...invocation.args],
  });

  return cursor;
};

/** A hook refresh must not destroy an adopted Codex draft.
 * @param {import('./tmux-driver.mjs').TmuxDriver} driver - Persistent terminal
 * @param {import('./types.d.ts').Session} session - Running session
 */
export const hookRefresh = async (driver, session) => {
  const security = await driver.runtime.services.settings.get('security');
  if (!session.staleHooks && session.gated === security.gate.enabled) {
    return 'keep';
  }
  const hints = driver.runtime.getProvider(session.provider).paneHints;
  if (hints?.composer === 'codex') {
    const pane = await driver.captureInput(hints);
    if (!emptyPrompt(pane, hints)) {
      return 'wait';
    }
  }
  return 'restart';
};
