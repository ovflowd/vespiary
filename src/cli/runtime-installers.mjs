import { invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import { INSTALL_TIMEOUT_MS, MODEL_PULL_TIMEOUT_MS } from './constants.mjs';
import { runInstallerScript } from './installers.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { CommandResult } from '#core/types.d.ts' */
/**
 * @import {
 *   RuntimeHost,
 *   RuntimeStep,
 *   RuntimeStepResult,
 * } from './runtime-types.d.ts'
 */

export const RUNTIME_NAMES = /** @type {const} */ (['ollama', 'mlx']);

/** Ollama's official Linux install script (ollama.com/download/linux). */
const OLLAMA_LINUX_SCRIPT = 'https://ollama.com/install.sh';

/**
 * A step that runs a command.
 *
 * @param {RuntimeStep['kind']} kind - What the step does
 * @param {string} command - The executable
 * @param {string[]} args - Its arguments
 * @returns {RuntimeStep} The step
 */
const commandStep = (kind, command, args) => ({
  kind,
  command,
  args,
  script: null,
  timeoutMs: kind === 'pull' ? MODEL_PULL_TIMEOUT_MS : INSTALL_TIMEOUT_MS,
});

/**
 * How Ollama installs on each platform, by its own docs: the install script
 * on Linux (it sets up a systemd service and asks for sudo), Homebrew on
 * macOS, winget on Windows.
 *
 * @param {RuntimeHost} host - The machine
 * @returns {Promise<RuntimeStep[]>} The install steps
 */
const ollamaInstall = async host => {
  if (host.platform === 'linux') {
    return [
      {
        kind: 'install',
        command: 'bash',
        args: [],
        script: OLLAMA_LINUX_SCRIPT,
        timeoutMs: INSTALL_TIMEOUT_MS,
      },
    ];
  }

  if (host.platform === 'darwin') {
    const brew = await host.which('brew', host.env);
    if (!brew) {
      throw invalid(
        'installing Ollama on macOS needs Homebrew; or install the app from https://ollama.com/download'
      );
    }

    return [
      commandStep('install', 'brew', ['install', 'ollama']),
      commandStep('start', 'brew', ['services', 'start', 'ollama']),
    ];
  }

  if (host.platform === 'win32') {
    return [
      commandStep('install', 'winget', [
        'install',
        '--id',
        'Ollama.Ollama',
        '--exact',
        '--accept-source-agreements',
        '--accept-package-agreements',
      ]),
    ];
  }

  throw invalid(`Ollama has no installer for ${host.platform}`);
};

/**
 * Refuses MLX anywhere but Apple silicon macOS, before anything runs.
 *
 * @param {RuntimeHost} host - The machine
 * @throws {VespiaryError} E_INVALID on another platform
 */
const assertMlxPlatform = host => {
  if (host.platform !== 'darwin' || host.arch !== 'arm64') {
    throw invalid(
      `MLX runs only on Apple silicon macOS (darwin-arm64), not ${host.platform}-${host.arch}; use Ollama here`
    );
  }
};

/**
 * How mlx-lm installs: as a tool of its own with uv or pipx, since macOS's
 * Python refuses `pip install` into the system (PEP 668).
 *
 * @param {RuntimeHost} host - The machine
 * @returns {Promise<RuntimeStep[]>} The install steps
 */
const mlxInstall = async host => {
  const uv = await host.which('uv', host.env);
  if (uv) {
    return [commandStep('install', 'uv', ['tool', 'install', 'mlx-lm'])];
  }

  const pipx = await host.which('pipx', host.env);
  if (pipx) {
    return [commandStep('install', 'pipx', ['install', 'mlx-lm'])];
  }

  throw invalid(
    'installing mlx-lm needs uv or pipx (brew install uv), so it gets an environment of its own'
  );
};

/**
 * The step that downloads a model. `ollama pull` stores it in Ollama's
 * library; mlx-lm has no pull command, so a one-token generation fetches the
 * model into the Hugging Face cache and proves it loads.
 *
 * @param {'ollama' | 'mlx'} runtime - The runtime
 * @param {string} model - The model
 * @returns {RuntimeStep} The pull step
 */
const pullStep = (runtime, model) =>
  runtime === 'ollama'
    ? commandStep('pull', 'ollama', ['pull', model])
    : commandStep('pull', 'mlx_lm.generate', [
        '--model',
        model,
        '--prompt',
        'ok',
        '--max-tokens',
        '1',
      ]);

/**
 * The exact commands `install runtime` would run: install the runtime unless
 * `skipInstall`, then pull the model if one is given.
 *
 * @param {{ runtime: 'ollama' | 'mlx', model: string | null, skipInstall: boolean }}
 * request - The runtime, the model and whether the runtime is already there
 * @param {RuntimeHost} host - The machine
 * @returns {Promise<RuntimeStep[]>} The steps, in order
 */
export const planRuntimeInstall = async (request, host) => {
  if (request.runtime === 'mlx') {
    assertMlxPlatform(host);
  }

  /** @type {RuntimeStep[]} */
  const steps = [];
  if (!request.skipInstall) {
    const install = request.runtime === 'ollama' ? ollamaInstall : mlxInstall;
    const planned = await install(host);
    steps.push(...planned);
  }

  if (request.model) {
    steps.push(pullStep(request.runtime, request.model));
  }

  return steps;
};

/**
 * The shell line a step stands for, for `--print`.
 *
 * @param {RuntimeStep} step - The step
 * @returns {string} The command line
 */
export const runtimeStepCommand = step =>
  step.script
    ? `curl -fsSL ${step.script} -o install.sh && bash install.sh`
    : [step.command, ...step.args].join(' ');

/**
 * Runs one step.
 *
 * @param {RuntimeStep} step - The step
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<CommandResult>} The outcome
 */
const runStep = (step, env) =>
  step.script
    ? runInstallerScript(step.script, step.args, env)
    : runCommand(step.command, step.args, { env, timeoutMs: step.timeoutMs });

/**
 * Runs the steps in order and stops at the first that fails, since a pull
 * without the runtime cannot work.
 *
 * @param {RuntimeStep[]} steps - The plan
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: RuntimeStep) => void, run?: (step: RuntimeStep, env: NodeJS.ProcessEnv) => Promise<CommandResult> }}
 * options - The environment, a progress callback and, for tests, the runner
 * @returns {Promise<RuntimeStepResult[]>} One result per step that ran
 */
export const runRuntimeInstall = async (
  steps,
  { env, onStep, run = runStep }
) => {
  /** @type {RuntimeStepResult[]} */
  const results = [];
  for (const step of steps) {
    onStep?.(step);
    const outcome = await run(step, env);
    const ok = outcome.code === 0;
    const error =
      outcome.error ??
      (outcome.stderr.trim().split('\n').slice(-3).join(' ') ||
        `exit code ${outcome.code}`);
    results.push({ step, ok, ...(ok ? {} : { error }) });
    if (!ok) {
      break;
    }
  }

  return results;
};

/**
 * What to do once the runtime and model are in place.
 *
 * @param {'ollama' | 'mlx'} runtime - The runtime
 * @param {string | null} model - The model pulled, if any
 * @returns {string[]} The next steps
 */
export const runtimeNextSteps = (runtime, model) => {
  const name = model ?? '<model>';
  const start =
    runtime === 'ollama'
      ? 'give coding agents room: run the Ollama server with OLLAMA_CONTEXT_LENGTH=32768 or more'
      : `start the server: mlx_lm.server --model ${name} --host 127.0.0.1 --port 8080`;

  return [
    start,
    `vespiary config set providers.${runtime}.model ${name}`,
    `vespiary swarm use ${runtime}:${name}`,
  ];
};
