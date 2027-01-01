import { randomBytes } from 'node:crypto';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { cutStart } from '#core/text.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';
import {
  hasReadOutside,
  mayHoldOutside,
} from '#services/issues/outside-session.mjs';

import { oldest } from '../conversation-since.mjs';
import { launchTarget } from '../instances.mjs';
import { emptyPrompt } from '../pane-input.mjs';
import { resumePromptFor } from '../resume.mjs';
import { startCursor, transcriptDir } from '../transcripts.mjs';
import { headlessSessionKey } from '../wake-events.mjs';

/** @import { TmuxDriver } from './driver.mjs' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { Invocation, ProviderAdapter } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/**
 * @import {
 *   Prepared,
 *   ResumeOptions,
 *   Session,
 *   Tmux,
 *   TranscriptCursor,
 * } from '../types.d.ts'
 */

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
 * The settings a session starts with, and what its provider chose for those
 * not set. Told apart from a chosen model, that is not what the CLI picks.
 *
 * @param {Settings['orchestrator']} settings - The orchestrator's settings
 * @param {Prepared['build']} build - What the provider is given
 * @returns {ReturnType<typeof launchTarget> & Partial<Pick<Session, 'defaultModel' | 'defaultEffort'>>}
 * The target of the start
 */
export const startTarget = (settings, build) => ({
  ...launchTarget({ ...settings, mode: 'tmux' }),
  ...(!settings.model && build.model && { defaultModel: build.model }),
  ...(!settings.effort &&
    build.effort && {
      defaultEffort: /** @type {Session['effort']} */ (build.effort),
    }),
});

/**
 * The conversation a start goes on with, or the new one it begins. One that may
 * hold outside issue text is left behind. A continued one may be that of the
 * turns made without a terminal.
 *
 * Once an orchestrator has read such text, a new conversation stays `unproven`
 * until the CLI is seen working in it: before that, its last one may still be
 * an older one.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {string} provider - The provider
 * @param {{ resumable: boolean, started: any }} start - Whether the last one
 * can be continued, and the record of the last start
 * @returns {Promise<{ continued: boolean, since: number | undefined,
 * unproven?: true }>} The conversation, with when it began if known
 */
export const conversationFor = async (
  runtime,
  provider,
  { resumable, started }
) => {
  const { kv } = runtime.services;
  const key = headlessSessionKey(runtime, provider);

  if (resumable) {
    const turns = await runtime.kvGet(key);
    const since = oldest(...[started, turns].filter(Boolean));
    const held = await mayHoldOutside(kv.get, runtime.id, since);

    if (!held) {
      return { continued: true, since };
    }

    await runtime.kvDelete(key);
  }

  const read = await hasReadOutside(kv.get, runtime.id);

  return {
    continued: false,
    since: runtime.clock.now(),
    ...(read && { unproven: true }),
  };
};

/**
 * Notes that the session's new conversation exists once the CLI is seen working
 * in it, so a later start can continue it.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {Session} session - The running session
 * @param {boolean[]} working - Signs that it works
 * @returns {Promise<void>}
 */
export const proveConversation = async (runtime, session, working) => {
  if (!session.unproven || !working.includes(true)) {
    return;
  }

  const started = await lastStart(runtime, session.provider);
  const { unproven: _unproven, ...proven } = started ?? {};
  await runtime.kvSet(`started:${runtime.nodeId}:${session.provider}`, proven);
  delete session.unproven;
};

/**
 * Records the session that now runs in the pane.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {string} provider - Its provider
 * @param {Record<string, unknown>} start - How it was started
 * @returns {Promise<void>}
 */
export const saveStart = async (runtime, provider, start) => {
  await runtime.kvSet(`started:${runtime.nodeId}:${provider}`, {
    ...start,
    groupWrites: false,
  });
  await runtime.kvSet(`pane:${runtime.nodeId}`, provider);
};

/**
 * Whether jobs can change what a session makes, as with an earlier release.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {any} started - How the session was started
 * @returns {boolean} True when it has to start again
 */
export const isOpenSession = ({ ctx }, started) =>
  Boolean(ctx.config.executor?.agentUser) && started?.groupWrites !== false;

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
  const output = cutStart(lines.slice(-3).join(' | '), 400);

  return `the session exited right after it started${status}${output ? `: ${output}` : ''}`;
};

/**
 * Builds the CLI's invocation with the resume prompt and writes the files it
 * needs.
 *
 * @param {OrchestratorRuntime} runtime - The shared runtime
 * @param {Prepared} prepared - The prepared session
 * @param {Pick<ResumeOptions, 'reason' | 'continued' | 'pending'>} start - Why it
 * starts, whether it continues the last conversation, and its waiting work
 * @returns {Promise<Invocation>} The invocation
 */
export const buildInteractiveInvocation = async (
  runtime,
  { adapter, build },
  start
) => {
  const prompt = await resumePromptFor(runtime, start);
  const invocation = adapter.buildInteractive({
    ...build,
    initialPrompt: prompt,
    resume: start.continued,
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
  const dir = transcriptDir(adapter.id, env, runtime.dir);
  let cursor = null;
  if (dir) {
    cursor = await startCursor(dir);
  }

  try {
    await writeJsonAtomic(envFile, env, { mode: 0o600 });
    await tmux.newSession({
      width: settings.console.defaultSize.columns,
      height: settings.console.defaultSize.rows,
      cwd: runtime.dir,
      argv: [...launcher, envFile, invocation.command, ...invocation.args],
    });
  } catch (error) {
    // Nothing runs that would read and delete it.
    await unlink(envFile).catch(() => {});
    throw error;
  }

  return cursor;
};

/**
 * Removes the environment files, with a credential and a token in them, that
 * a start left when the machine or the daemon died before the launcher read
 * one: an orchestrator's or a sign-in's. Only those from before the daemon's
 * start, so one being started keeps its file. Never throws, since the daemon
 * has to start all the same.
 *
 * @param {string} runDir - The daemon's `run` folder
 * @param {number} before - The daemon's start, in ms
 * @returns {Promise<{ removed: number, failed: string[] }>} How many it
 * removed, and the names of those it could not
 */
export const wipeLeftoverEnvFiles = async (runDir, before) => {
  /** @type {string[]} */
  const failed = [];
  let removed = 0;
  const names = await readdir(runDir).catch(() => []);
  // `.<name>.<random>.tmp` is one that was being written.
  for (const name of names.filter(entry =>
    /^\.?(?:orchestrator|login)-[\da-f]+\.env\.json(?:\.[\da-f]+\.tmp)?$/.test(
      entry
    )
  )) {
    const file = join(runDir, name);
    try {
      const info = await lstat(file);
      if (info.mtimeMs < before) {
        await unlink(file);
        removed += 1;
      }
    } catch (error) {
      // The launcher deletes a file it has read.
      if (!isNotFound(error)) {
        failed.push(name);
      }
    }
  }

  return { removed, failed };
};

/** A hook refresh must not destroy an adopted Codex draft.
 * @param {TmuxDriver} driver - Persistent terminal
 * @param {Session} session - Running session
 * @returns {Promise<"keep" | "restart" | "wait">}
 * Whether to keep the session, wait for a draft, or restart with new hooks.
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
