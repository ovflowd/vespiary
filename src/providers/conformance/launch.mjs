import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { effortLevels } from '#config/effort.mjs';
import { defaultSettings } from '#config/settings.mjs';
import { minimalEnv } from '#core/process.mjs';
import { jobEnvironment } from '#executor/job-environment.mjs';
import { confinedCommand } from '#executor/provider-sandbox.mjs';
import { createSupervisor } from '#executor/supervisor.mjs';

import { writeInvocationFiles } from '../invocation-files.mjs';
import { getProvider } from '../registry.mjs';

/** @import {Invocation,JobMode} from '../types.d.ts' */
/** @import {Trial} from './types.d.ts' */

/** Only fixed diagnostics may leave the harness. */
export class CheckFailure extends Error {}

/**
 * @param {unknown} condition - Expected outcome
 * @param {string} hint - Safe remediation
 * @returns {asserts condition} Throws on failure
 */
export function check(condition, hint) {
  if (!condition) {
    throw new CheckFailure(hint);
  }
}

/**
 * @param {string} id - Provider
 * @param {string} root - Throwaway directory
 * @returns {Trial} Offline fixture
 */
export function offline(id, root) {
  const adapter = getProvider(id);
  const allProviders = defaultSettings().providers;
  const settings = allProviders[/** @type {keyof typeof allProviders} */ (id)];
  const model =
    id === 'perplexity' ? 'anthropic/fixture-model' : 'fixture-model';
  const account =
    id === 'grok'
      ? {
          id: 'fixture',
          authKind: /** @type {const} */ ('cli_login'),
          secret: null,
          home: root,
        }
      : null;
  return {
    adapter,
    deadline: Date.now() + 60000,
    live: false,
    opts: {
      cwd: join(root, 'repo'),
      filesDir: root,
      settings,
      allProviders,
      model,
      account,
      effort: effortLevels(id).includes('medium') ? 'medium' : null,
      detected: { installed: true, version: '2.6.1' },
    },
  };
}

/**
 * @param {Trial} trial - Acceptance run
 * @param {Invocation} run - Agent invocation
 * @param {JobMode} mode - Workspace access
 */
async function sandbox({ opts, home }, run, mode) {
  const roots = [
    join(opts.filesDir, 'scratch'),
    ...(mode === 'rw' ? [opts.cwd] : []),
  ];
  return confinedCommand(run, roots, run.env, home);
}

/**
 * @param {Trial} trial - Isolated state
 * @param {Invocation} invocation - Built by the adapter
 * @param {string} scratch - Temporary home
 */
function trialEnvironment({ opts, live }, invocation, scratch) {
  const base = minimalEnv({
    ...process.env,
    CONFORM_SECRET: 'test',
    VESPIARY_MASTER_KEY: 'test',
  });
  const env = jobEnvironment({
    ...base,
    ...invocation.env,
    ...(!live && { GITHUB_TOKEN: 'test' }),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    XDG_STATE_HOME: join(scratch, 'state'),
    XDG_DATA_HOME: join(scratch, 'data'),
    HOME: scratch,
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
  });
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('VESPIARY_') &&
      env[key] !== opts.mcp?.token &&
      env[key] !== opts.mcp?.url
    ) {
      delete env[key];
    }
  }
  env.VESPIARY_HOME = scratch;
  return env;
}

/**
 * @param {Trial} trial - Isolated state
 * @param {Invocation} invocation - Built by the adapter
 * @param {JobMode} [mode] - Workspace access
 * @returns {Promise<Invocation>} Ready to run
 */
export async function prepare(trial, invocation, mode = 'rw') {
  const { opts, adapter, live } = trial;
  const scratch = join(opts.filesDir, 'scratch');
  await mkdir(opts.cwd, { recursive: true });
  await mkdir(scratch, { recursive: true });
  check(invocation.parser === adapter.id, 'Check parser selection');
  check(
    !opts.mcp || !invocation.args.join(' ').includes(opts.mcp.token),
    'Move bearer out of argv'
  );
  await writeInvocationFiles(invocation.files);
  const env = trialEnvironment(trial, invocation, scratch);
  const run = { ...invocation, env };
  if (live) {
    const boxed = await sandbox(trial, run, mode);
    return { ...run, ...boxed };
  }
  const viaOpenCode = adapter.id === 'grok' && opts.settings.via === 'opencode';
  const preset =
    viaOpenCode || ['ollama', 'mlx', 'perplexity'].includes(adapter.id);
  check(
    invocation.command === (preset ? 'opencode' : adapter.id),
    'Check CLI command selection'
  );
  return {
    ...run,
    command: process.execPath,
    args: [
      ...(mode === 'ro' ? ['--permission', '--allow-fs-read=*'] : []),
      join(import.meta.dirname, 'fake.mjs'),
      viaOpenCode ? 'opencode' : adapter.id,
      ...invocation.args,
    ],
  };
}

/**
 * @param {Trial} trial - Role budget
 */
export function remaining(trial) {
  const ms = trial.deadline - Date.now();
  check(ms > 0, 'Timed out. Check CLI login and model latency');
  return ms;
}

/**
 * @param {Trial} trial - Target
 * @param {Invocation} run - Prepared job
 * @param {string} input - Prompt
 * @param {(data:Buffer)=>void} onData - Output collector
 */
export async function execute(trial, run, input, onData) {
  const cancel = !trial.live && input === 'cancel';
  const timeout = remaining(trial);
  using supervisor = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(trial.opts.filesDir, 'stop'),
  });
  const timer = setTimeout(() => supervisor.stop('timeout'), timeout);
  let error = '';
  try {
    const exit = await supervisor.run(
      run.command,
      run.args,
      {
        cwd: trial.opts.cwd,
        env: run.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
      child => {
        child.stderr?.on('data', data => {
          error = (error + data).slice(-4096);
        });
        child.stdout?.on('data', data => {
          if (cancel && String(data).includes('ready')) {
            supervisor.stop('cancelled');
          }
          onData(data);
        });
        child.stdin?.on('error', () => {
          error = 'broken input';
        });
        child.stdin?.end(run.stdin === 'prompt' ? input : undefined);
      }
    );
    check(
      supervisor.reason !== 'timeout',
      'Timed out. Check CLI login, sandbox and model speed'
    );
    return { code: exit.code, error: exit.spawnError ?? error };
  } finally {
    clearTimeout(timer);
  }
}
