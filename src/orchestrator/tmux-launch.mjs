import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { unavailable } from '#core/errors.mjs';
import { writeJsonAtomic } from '#core/fs.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';

import { buildResumePrompt } from './resume.mjs';
import { startCursor, transcriptDir } from './transcripts.mjs';

/** @import { Invocation, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Prepared, Tmux, TranscriptCursor } from './types.d.ts' */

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
 * @param {{ reason: string, continued: boolean }} start - Why it starts, and
 * whether it continues the last conversation
 * @returns {Promise<Invocation>} The invocation
 */
export const buildInteractiveInvocation = async (
  runtime,
  { adapter, build },
  { reason, continued }
) => {
  const prompt = await buildResumePrompt({
    services: runtime.services,
    now: runtime.clock.now(),
    reason,
    nodeId: runtime.nodeId,
    continued,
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
  { adapter, envFor },
  invocation
) => {
  const { paths } = runtime.ctx;
  const env = envFor(invocation);
  await seedSession(runtime, adapter, env);
  const envFile = join(
    paths.run,
    `orchestrator-${randomBytes(8).toString('hex')}.env.json`
  );
  const dir = transcriptDir(adapter.id, env, runtime.dir);
  let cursor = null;
  if (dir) {
    cursor = await startCursor(dir);
  }

  const leading = await runtime.stillLeader('launching tmux');
  if (!leading || runtime.manualStop) {
    throw unavailable('orchestrator no longer active');
  }
  await writeJsonAtomic(envFile, env, { mode: 0o600 });
  await tmux.newSession({
    cwd: runtime.dir,
    argv: [...launcher, envFile, invocation.command, ...invocation.args],
  });

  return cursor;
};
