import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { signalGroup } from '#executor/proc.mjs';
import { runHeadlessTurn, wakePrompt } from '#orchestrator/headless.mjs';
import { classifyFailure } from '#services/account-failure.mjs';

import { recovery } from './job.mjs';
import { check, offline, prepare, remaining } from './launch.mjs';
import { privateOrchestrator } from './mcp.mjs';
import { interactive } from './terminal.mjs';

/** @import {Trial} from './types.d.ts' */

/**
 * @param {Trial} trial - Provider and throwaway session
 * @param {string} prompt - Wake or nudge
 * @param {string} [sessionId] - Resume after restart
 */
async function runTurn(trial, prompt, sessionId) {
  const { opts, adapter } = trial;
  check(adapter.buildHeadlessTurn, 'Implement headless turns');
  const run = adapter.buildHeadlessTurn({
    ...opts,
    initialPrompt: prompt,
    sessionId,
  });
  const invocation = await prepare(trial, run);
  let group;
  try {
    const result = await runHeadlessTurn({
      invocation,
      adapter,
      cwd: opts.cwd,
      prompt,
      timeoutMs: remaining(trial),
      /** Keep all descendants in the disposable turn’s group.
       * @param command - Executable
       * @param args - Adapter arguments
       * @param options - Private environment and pipes */
      spawn(command, args, options) {
        const child = spawn(command, args, { ...options, detached: true });
        group = child.pid;
        child.once('exit', () => signalGroup(child.pid, 'SIGKILL'));
        return child;
      },
    });
    return result;
  } finally {
    signalGroup(group, 'SIGKILL');
  }
}

/**
 * @param {Trial} trial - Provider and throwaway session
 * @param {string} prompt - Wake or nudge
 * @param {string} [sessionId] - Resume after restart
 */
async function turn(trial, prompt, sessionId) {
  const result = await runTurn(trial, prompt, sessionId);
  check(
    !result.error && result.exitCode === 0,
    `Headless turn failed. ${recovery(result.error ?? '')}`
  );
  return result;
}

/** @param {Trial} trial - Provider receiving the reassigned request */
function predecessor(trial) {
  const id = trial.adapter.id === 'copilot' ? 'codex' : 'copilot';
  const first = offline(id, join(trial.opts.filesDir, 'previous'));
  first.deadline = trial.deadline;
  return {
    id,
    /** Exercise a failed turn before reassigning its request. */
    async attempt() {
      const result = await runTurn(first, 'error=rate limit exceeded');
      check(
        classifyFailure(result.error ?? '') === 'limit',
        'Check provider rate-limit detection before handoff'
      );
      return result.exitCode === 0;
    },
  };
}

/**
 * @param {Trial} trial - Isolated orchestrator
 */
export async function orchestratorContract(trial) {
  const { adapter, opts, live } = trial;
  await using instance = await privateOrchestrator(
    opts.filesDir,
    adapter.id,
    live,
    live ? undefined : predecessor(trial)
  );
  opts.cwd = instance.identity.dir;
  opts.mcp = instance.mcp;
  const wake = live
    ? 'Call list_requests, then set_status with text exactly "conformance ok". Do nothing else.'
    : `fixture=${instance.fixture}`;
  if (live && trial.mode === 'tmux') {
    await interactive(trial, wake, () => instance.calls.size === 2);
    return;
  }
  const result = await turn(trial, live ? wake : wakePrompt([wake]));
  const expected = live ? 2 : 6;
  check(
    instance.calls.size === expected,
    `Check Vespiary MCP authorization and tool support. Missing successful calls to ${[
      'list_requests',
      'set_status',
      'reply',
      'job_result',
      'queue_enqueue',
      'ack_jobs',
    ]
      .slice(0, expected)
      .filter(name => !instance.calls.has(name))
      .join(', ')}`
  );
  if (live) {
    return;
  }
  check(result.sessionId, 'Check session ID extraction');
  const resumed = await turn(trial, 'nudge', result.sessionId);
  check(
    resumed.sessionId === result.sessionId,
    'Check session resume arguments'
  );
  if (adapter.capabilities.interactive) {
    await interactive(trial, 'interactive-wake', () => false);
  }
}
